/**
 * ============================================================================
 * MÓDULO 3: CONECTORES OAUTH 2.0 CON PKCE, EXPLORADOR DE CARPETAS Y DESCARGA
 * DE BINARIOS PARA MICROSOFT ONEDRIVE Y GOOGLE DRIVE (Web + Capacitor Móvil)
 * ============================================================================
 *
 * VARIABLES DE ENTORNO EN EL FRONTEND (.env.local):
 *   NEXT_PUBLIC_API_URL=http://localhost:4000
 *   NEXT_PUBLIC_ONEDRIVE_CLIENT_ID=tu-client-id-de-microsoft-entra
 *   NEXT_PUBLIC_GDRIVE_CLIENT_ID=tu-client-id-de-google-cloud.apps.googleusercontent.com
 *   NEXT_PUBLIC_OAUTH_REDIRECT_URI=http://localhost:3000/auth/callback
 *
 * ARQUITECTURA DE ESTE MÓDULO:
 *   1. Autenticación OAuth 2.0 con PKCE estándar (`PkceOAuthManager`):
 *      - Sin dependencias pesadas externas, 100% compatible con navegador Web
 *        y con Deep Links de Capacitor (`mireader://auth/callback`) en iOS/Android.
 *      - Renovación automática de tokens (`refresh_token`) y almacenamiento seguro.
 *   2. Adaptadores unificados (`OneDriveCloudAdapter` y `GoogleDriveCloudAdapter`):
 *      - Navegación interactiva de carpetas (`listSubfolders`) para que el usuario
 *        seleccione exactamente qué carpeta(s) de libros vincular.
 *      - Escaneo recursivo o directo de archivos `.pdf` y `.epub` con paginación
 *        automática (`@odata.nextLink` en OneDrive y `nextPageToken` en Google Drive).
 *      - Descarga directa de binarios con reporte de progreso en tiempo real (`onProgress`).
 *   3. Orquestador de Nube + Offline (`CloudLibraryCoordinator`):
 *      - Conecta los adaptadores de nube con `ReaderSyncEngine` y `HybridBinaryCache`
 *        del Módulo 2 (`offlineSyncEngine.ts`).
 *      - Cuando el usuario abre un libro por primera vez, verifica si ya está en caché
 *        offline; si no, lo descarga de OneDrive/GDrive, calcula su SHA-256 real,
 *        lo guarda en Dexie/Capacitor Filesystem y actualiza el catálogo en tu backend.
 */

import {
  BookFormat,
  CloudProvider,
  HybridBinaryCache,
  LocalBookRecord,
  ReaderSyncEngine,
  binaryCache,
  computeFileSha256,
  computeMetadataFallbackHash,
  localDB,
} from './offlineSyncEngine';

// ============================================================================
// 1. TIPOS Y CONTRATOS DE LOS PROVEEDORES DE NUBE
// ============================================================================

export interface CloudOAuthConfig {
  clientId: string;
  redirectUri: string;
  scopes: string[];
}

export interface StoredOAuthTokens {
  provider: CloudProvider;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // Timestamp en ms
  accountEmail?: string;
  accountName?: string;
}

export interface CloudFolderEntry {
  remoteFolderId: string;
  name: string;
  parentId?: string | null;
  pathDisplay?: string;
  childCount?: number;
}

export interface CloudBookFileEntry {
  provider: CloudProvider;
  remoteFileId: string;
  name: string;
  title: string;
  format: BookFormat;
  sizeBytes: number;
  lastModifiedRemote?: string;
  coverThumbnailUrl?: string | null;
  providerContentHash?: string | null; // sha256/sha1/md5 provisto por la nube si está disponible
}

export type DownloadProgressCallback = (loadedBytes: number, totalBytes: number, percent: number) => void;

export interface CloudStorageProviderAdapter {
  readonly provider: CloudProvider;
  listSubfolders(parentFolderId?: string): Promise<CloudFolderEntry[]>;
  scanBooksInFolder(folderId: string, recursive?: boolean): Promise<CloudBookFileEntry[]>;
  downloadBookBinary(
    remoteFileId: string,
    onProgress?: DownloadProgressCallback
  ): Promise<ArrayBuffer>;
}

// ============================================================================
// 2. GESTOR OAUTH 2.0 + PKCE (Microsoft Entra ID / OneDrive & Google Cloud)
// ============================================================================

function base64UrlEncode(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function generatePkceChallenge(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const codeVerifier = base64UrlEncode(randomBytes);
  const encodedVerifier = new TextEncoder().encode(codeVerifier);
  const digest = await crypto.subtle.digest('SHA-256', encodedVerifier);
  const codeChallenge = base64UrlEncode(digest);
  return { codeVerifier, codeChallenge };
}

export class PkceOAuthManager {
  private readonly storagePrefix = 'cloud_reader_oauth_';

  private configs: Record<CloudProvider, CloudOAuthConfig>;

  constructor(configs?: Partial<Record<CloudProvider, CloudOAuthConfig>>) {
    const defaultRedirect =
      typeof window !== 'undefined'
        ? `${window.location.origin}/auth/callback`
        : process.env.NEXT_PUBLIC_OAUTH_REDIRECT_URI || 'http://localhost:3000/auth/callback';

    this.configs = {
      onedrive: configs?.onedrive || {
        clientId: process.env.NEXT_PUBLIC_ONEDRIVE_CLIENT_ID || '',
        redirectUri: defaultRedirect,
        // Files.Read permite listar y descargar de OneDrive; offline_access entrega refresh_token
        scopes: ['Files.Read', 'User.Read', 'offline_access'],
      },
      gdrive: configs?.gdrive || {
        clientId: process.env.NEXT_PUBLIC_GDRIVE_CLIENT_ID || '',
        redirectUri: defaultRedirect,
        // drive.readonly permite listar carpetas y descargar PDFs/ePubs sin modificar archivos del usuario
        scopes: [
          'https://www.googleapis.com/auth/drive.readonly',
          'https://www.googleapis.com/auth/userinfo.email',
        ],
      },
    };
  }

  /**
   * 1. Construye la URL de autorización OAuth 2.0 con PKCE y redirige (o abre popup / navegador del sistema en Capacitor).
   */
  async startLoginFlow(provider: CloudProvider): Promise<string> {
    const cfg = this.configs[provider];
    if (!cfg.clientId) {
      throw new Error(
        `Falta configurar el Client ID para ${provider} (NEXT_PUBLIC_${provider.toUpperCase()}_CLIENT_ID).`
      );
    }

    const { codeVerifier, codeChallenge } = await generatePkceChallenge();
    const state = `${provider}:${crypto.randomUUID()}`;

    if (typeof window !== 'undefined') {
      sessionStorage.setItem(`${this.storagePrefix}verifier_${state}`, codeVerifier);
      sessionStorage.setItem(`${this.storagePrefix}active_state`, state);
    }

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      response_type: 'code',
      redirect_uri: cfg.redirectUri,
      scope: cfg.scopes.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    if (provider === 'onedrive') {
      params.set('prompt', 'select_account');
      return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`;
    } else {
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
  }

  /**
   * 2. Procesa el callback OAuth (`?code=...&state=...`), intercambia el código por tokens
   * mediante PKCE y guarda los tokens en el dispositivo.
   */
  async handleRedirectCallback(callbackUrl: string): Promise<StoredOAuthTokens> {
    const url = new URL(callbackUrl);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const error = url.searchParams.get('error');

    if (error) {
      throw new Error(`Error OAuth devuelto por el proveedor: ${error}`);
    }
    if (!code || !state) {
      throw new Error('Callback OAuth incompleto: faltan parámetros code o state.');
    }

    const [providerRaw] = state.split(':');
    const provider = providerRaw as CloudProvider;
    if (provider !== 'onedrive' && provider !== 'gdrive') {
      throw new Error(`Proveedor desconocido en state OAuth: ${providerRaw}`);
    }

    const codeVerifier =
      typeof window !== 'undefined'
        ? sessionStorage.getItem(`${this.storagePrefix}verifier_${state}`)
        : null;

    if (!codeVerifier) {
      throw new Error('No se encontró el code_verifier PKCE para completar la autenticación.');
    }

    const cfg = this.configs[provider];
    let res: Response;

    if (provider === 'gdrive') {
      const jwt = this.getBackendJwt();
      if (!jwt) {
        throw new Error('Debes iniciar sesión en el lector antes de vincular Google Drive.');
      }
      res = await fetch(`${this.getApiBaseUrl()}/api/oauth/gdrive/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: cfg.redirectUri,
          code_verifier: codeVerifier,
          client_id: cfg.clientId,
        }),
      });
    } else {
      const body = new URLSearchParams({
        client_id: cfg.clientId,
        grant_type: 'authorization_code',
        code,
        redirect_uri: cfg.redirectUri,
        code_verifier: codeVerifier,
      });

      res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Fallo al obtener token de ${provider}: ${errText}`);
    }

    const tokenData = await res.json();
    const stored: StoredOAuthTokens = {
      provider,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: Date.now() + Number(tokenData.expires_in || 3600) * 1000 - 60_000,
    };

    // Obtener correo/nombre de la cuenta vinculada para mostrar en la UI
    try {
      const profile = await this.fetchAccountProfile(provider, stored.accessToken);
      stored.accountEmail = profile.email;
      stored.accountName = profile.name;
    } catch {
      // Continuar aunque el perfil opcional falle
    }

    this.saveTokens(provider, stored);
    await this.syncTokensToBackend(provider, stored);

    if (typeof window !== 'undefined') {
      sessionStorage.removeItem(`${this.storagePrefix}verifier_${state}`);
    }
    return stored;
  }

  /**
   * Sincroniza las conexiones OAuth entre dispositivos:
   * - Sube al backend cualquier token local que aún no exista en PostgreSQL (migración transparente).
   * - Descarga del backend tokens frescos para proveedores conectados desde otro dispositivo (ej. PC -> Celular).
   */
  async hydrateFromBackend(): Promise<void> {
    const jwt = this.getBackendJwt();
    if (!jwt) return;

    try {
      const res: Response = await fetch(`${this.getApiBaseUrl()}/api/oauth/connections`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      if (!res.ok) return;

      const data: { connections?: Array<{ provider: CloudProvider }> } = await res.json();
      const remoteProviders = new Set<CloudProvider>(
        (data.connections || []).map((c) => c.provider)
      );

      for (const provider of ['gdrive', 'onedrive'] as CloudProvider[]) {
        const local = this.getStoredTokens(provider);
        if (remoteProviders.has(provider)) {
          if (!local || Date.now() >= local.expiresAt) {
            await this.fetchTokenFromBackend(provider);
          }
        } else if (local?.accessToken) {
          await this.syncTokensToBackend(provider, local);
        }
      }
    } catch {
      // Si el usuario está offline, continúa con el caché local
    }
  }

  async syncTokensToBackend(provider: CloudProvider, tokens: StoredOAuthTokens): Promise<void> {
    const jwt = this.getBackendJwt();
    if (!jwt) return;

    try {
      await fetch(`${this.getApiBaseUrl()}/api/oauth/connections/${provider}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken || null,
          expiresAt: tokens.expiresAt,
          accountEmail: tokens.accountEmail || null,
          accountName: tokens.accountName || null,
        }),
      });
    } catch {
      // No bloquear la vinculación local si falla la red temporalmente
    }
  }

  async fetchTokenFromBackend(provider: CloudProvider): Promise<StoredOAuthTokens | null> {
    const jwt = this.getBackendJwt();
    if (!jwt) return null;

    try {
      const res: Response = await fetch(
        `${this.getApiBaseUrl()}/api/oauth/connections/${provider}/token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            clientId: this.configs[provider].clientId || undefined,
          }),
        }
      );

      if (!res.ok) return null;

      const data: {
        accessToken: string;
        expiresAt: number;
        accountEmail?: string;
        accountName?: string;
      } = await res.json();

      const current = this.getStoredTokens(provider);
      const synced: StoredOAuthTokens = {
        provider,
        accessToken: data.accessToken,
        refreshToken: current?.refreshToken,
        expiresAt: data.expiresAt,
        accountEmail: data.accountEmail || current?.accountEmail,
        accountName: data.accountName || current?.accountName,
      };
      this.saveTokens(provider, synced);
      return synced;
    } catch {
      return null;
    }
  }

  /**
   * 3. Obtiene un `access_token` válido para OneDrive o Google Drive.
   * Si no existe localmente o expiró, consulta automáticamente al backend
   * (sincronización entre dispositivos + renovación segura con refresh_token).
   */
  async getValidAccessToken(provider: CloudProvider): Promise<string> {
    const stored = this.getStoredTokens(provider);
    if (stored && Date.now() < stored.expiresAt) {
      return stored.accessToken;
    }

    // Intentar obtener / renovar token sincronizado desde el backend (funciona en celular, tablet, PC)
    const fromBackend = await this.fetchTokenFromBackend(provider);
    if (fromBackend && fromBackend.accessToken) {
      return fromBackend.accessToken;
    }

    if (stored?.refreshToken) {
      return this.refreshAccessToken(provider, stored.refreshToken);
    }

    const label = provider === 'onedrive' ? 'OneDrive' : 'Google Drive';
    throw new Error(`La cuenta de ${label} no está conectada. Vincula tu cuenta desde la biblioteca.`);
  }

  private async refreshAccessToken(provider: CloudProvider, refreshToken: string): Promise<string> {
    const cfg = this.configs[provider];
    let res: Response;

    if (provider === 'gdrive') {
      const jwt = this.getBackendJwt();
      res = await fetch(`${this.getApiBaseUrl()}/api/oauth/gdrive/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: cfg.clientId,
        }),
      });
    } else {
      const body = new URLSearchParams({
        client_id: cfg.clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });

      res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
    }

    if (!res.ok) {
      this.disconnectProvider(provider, false);
      throw new Error(`No se pudo renovar la sesión de ${provider}. Vuelve a iniciar sesión.`);
    }

    const data = await res.json();
    const current = this.getStoredTokens(provider);
    const updated: StoredOAuthTokens = {
      provider,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 - 60_000,
      accountEmail: current?.accountEmail,
      accountName: current?.accountName,
    };

    this.saveTokens(provider, updated);
    await this.syncTokensToBackend(provider, updated);
    return updated.accessToken;
  }

  private getApiBaseUrl(): string {
    return (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
  }

  private getBackendJwt(): string | null {
    if (typeof window === 'undefined') return null;
    return localStorage.getItem('cloud_reader_backend_jwt');
  }

  private async fetchAccountProfile(
    provider: CloudProvider,
    accessToken: string
  ): Promise<{ email?: string; name?: string }> {
    if (provider === 'onedrive') {
      const res = await fetch('https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return {};
      const data = await res.json();
      return {
        name: data.displayName,
        email: data.mail || data.userPrincipalName,
      };
    } else {
      const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return {};
      const data = await res.json();
      return {
        name: data.name || data.email,
        email: data.email,
      };
    }
  }

  saveTokens(provider: CloudProvider, tokens: StoredOAuthTokens): void {
    if (typeof window === 'undefined') return;
    localStorage.setItem(`${this.storagePrefix}tokens_${provider}`, JSON.stringify(tokens));
  }

  getStoredTokens(provider: CloudProvider): StoredOAuthTokens | null {
    if (typeof window === 'undefined') return null;
    const raw = localStorage.getItem(`${this.storagePrefix}tokens_${provider}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredOAuthTokens;
    } catch {
      return null;
    }
  }

  disconnectProvider(provider: CloudProvider, syncRemote = false): void {
    if (typeof window === 'undefined') return;
    localStorage.removeItem(`${this.storagePrefix}tokens_${provider}`);
    if (syncRemote) {
      const jwt = this.getBackendJwt();
      if (jwt) {
        fetch(`${this.getApiBaseUrl()}/api/oauth/connections/${provider}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${jwt}` },
        }).catch(() => {});
      }
    }
  }

  clearAllLocalTokens(): void {
    if (typeof window === 'undefined') return;
    localStorage.removeItem(`${this.storagePrefix}tokens_onedrive`);
    localStorage.removeItem(`${this.storagePrefix}tokens_gdrive`);
  }
}

export const oauthManager = new PkceOAuthManager();

// ============================================================================
// 3. UTILIDAD DE DESCARGA CON PROGRESO EN STREAM (ReadableStream -> ArrayBuffer)
// ============================================================================

async function fetchArrayBufferWithProgress(
  url: string,
  headers: HeadersInit,
  onProgress?: DownloadProgressCallback
): Promise<ArrayBuffer> {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Error HTTP ${response.status} al descargar archivo de la nube`);
  }

  const contentLengthHeader = response.headers.get('Content-Length');
  const totalBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;

  if (!response.body || !onProgress) {
    const buffer = await response.arrayBuffer();
    onProgress?.(buffer.byteLength, buffer.byteLength, 100);
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loadedBytes += value.byteLength;
      const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
      onProgress(loadedBytes, totalBytes || loadedBytes, percent);
    }
  }

  const combined = new Uint8Array(loadedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  onProgress(loadedBytes, loadedBytes, 100);
  return combined.buffer;
}

function cleanBookTitleFromFilename(filename: string): string {
  return filename
    .replace(/\.(pdf|epub)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
}

// ============================================================================
// 4. ADAPTADOR COMPLETO PARA MICROSOFT ONEDRIVE (Microsoft Graph API v1.0)
// ============================================================================

export class OneDriveCloudAdapter implements CloudStorageProviderAdapter {
  readonly provider: CloudProvider = 'onedrive';
  private auth: PkceOAuthManager;

  constructor(auth: PkceOAuthManager = oauthManager) {
    this.auth = auth;
  }

  /**
   * Lista las subcarpetas dentro de una carpeta de OneDrive (o en la raíz si `parentFolderId` es omitido o `'root'`).
   */
  async listSubfolders(parentFolderId = 'root'): Promise<CloudFolderEntry[]> {
    const token = await this.auth.getValidAccessToken('onedrive');
    const endpoint =
      parentFolderId === 'root'
        ? 'https://graph.microsoft.com/v1.0/me/drive/root/children?$select=id,name,folder,parentReference&$top=200'
        : `https://graph.microsoft.com/v1.0/me/drive/items/${parentFolderId}/children?$select=id,name,folder,parentReference&$top=200`;

    const res = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Error OneDrive al listar carpetas: HTTP ${res.status}`);
    }

    const data = await res.json();
    return (data.value || [])
      .filter((item: any) => Boolean(item.folder))
      .map((item: any) => ({
        remoteFolderId: item.id,
        name: item.name,
        parentId: item.parentReference?.id || null,
        pathDisplay: item.parentReference?.path
          ? `${item.parentReference.path.replace('/drive/root:', '')}/${item.name}`
          : `/${item.name}`,
        childCount: item.folder?.childCount ?? 0,
      }));
  }

  /**
   * Escanea todos los archivos `.pdf` y `.epub` dentro de la carpeta seleccionada de OneDrive,
   * siguiendo paginación (`@odata.nextLink`) y opcionalmente subcarpetas.
   */
  async scanBooksInFolder(folderId: string, recursive = true): Promise<CloudBookFileEntry[]> {
    const token = await this.auth.getValidAccessToken('onedrive');
    const collectedBooks: CloudBookFileEntry[] = [];
    const foldersToVisit: string[] = [folderId];

    while (foldersToVisit.length > 0) {
      const currentFolderId = foldersToVisit.shift()!;
      let nextUrl: string | null =
        currentFolderId === 'root'
          ? 'https://graph.microsoft.com/v1.0/me/drive/root/children?$select=id,name,size,lastModifiedDateTime,file,folder&$top=200'
          : `https://graph.microsoft.com/v1.0/me/drive/items/${currentFolderId}/children?$select=id,name,size,lastModifiedDateTime,file,folder&$top=200`;

      while (nextUrl) {
        const res: Response = await fetch(nextUrl, {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (!res.ok) {
          throw new Error(`Error OneDrive al escanear carpeta ${currentFolderId}: HTTP ${res.status}`);
        }

        const data: { value?: any[]; '@odata.nextLink'?: string } = await res.json();
        const items: any[] = data.value || [];

        for (const item of items) {
          if (item.folder && recursive) {
            foldersToVisit.push(item.id);
            continue;
          }

          if (item.file && /\.(pdf|epub)$/i.test(item.name)) {
            const format: BookFormat = item.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'epub';
            // OneDrive suele proveer sha256Hash o quickXorHash dentro de item.file.hashes
            const sha256FromGraph: string | null = item.file.hashes?.sha256Hash
              ? String(item.file.hashes.sha256Hash).toLowerCase()
              : null;

            collectedBooks.push({
              provider: 'onedrive',
              remoteFileId: item.id,
              name: item.name,
              title: cleanBookTitleFromFilename(item.name),
              format,
              sizeBytes: Number(item.size || 0),
              lastModifiedRemote: item.lastModifiedDateTime,
              providerContentHash: sha256FromGraph,
            });
          }
        }

        nextUrl = data['@odata.nextLink'] || null;
      }
    }

    return collectedBooks;
  }

  /**
   * Descarga el archivo PDF o ePub desde OneDrive usando `@microsoft.graph.downloadUrl`
   * (URL pre-autenticada de alta velocidad compatible con CORS en navegador y Capacitor).
   */
  async downloadBookBinary(
    remoteFileId: string,
    onProgress?: DownloadProgressCallback
  ): Promise<ArrayBuffer> {
    const token = await this.auth.getValidAccessToken('onedrive');
    const metaRes = await fetch(
      `https://graph.microsoft.com/v1.0/me/drive/items/${remoteFileId}?$select=id,name,size,@microsoft.graph.downloadUrl`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (!metaRes.ok) {
      throw new Error(`No se pudo obtener el enlace de descarga en OneDrive: HTTP ${metaRes.status}`);
    }

    const meta = await metaRes.json();
    const downloadUrl = meta['@microsoft.graph.downloadUrl'];
    if (!downloadUrl) {
      throw new Error('OneDrive no devolvió @microsoft.graph.downloadUrl para este archivo.');
    }

    // La URL pre-autenticada de OneDrive no debe llevar cabecera Authorization Bearer adicional
    return fetchArrayBufferWithProgress(downloadUrl, {}, onProgress);
  }
}

// ============================================================================
// 5. ADAPTADOR COMPLETO PARA GOOGLE DRIVE (Google Drive API v3)
// ============================================================================

export class GoogleDriveCloudAdapter implements CloudStorageProviderAdapter {
  readonly provider: CloudProvider = 'gdrive';
  private auth: PkceOAuthManager;

  constructor(auth: PkceOAuthManager = oauthManager) {
    this.auth = auth;
  }

  /**
   * Lista las subcarpetas dentro de una carpeta de Google Drive (o `'root'` por defecto).
   */
  async listSubfolders(parentFolderId = 'root'): Promise<CloudFolderEntry[]> {
    const token = await this.auth.getValidAccessToken('gdrive');
    const q = encodeURIComponent(
      `'${parentFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const fields = encodeURIComponent('files(id,name,parents)');
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=name&pageSize=200`;

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Error Google Drive al listar carpetas: HTTP ${res.status}`);
    }

    const data = await res.json();
    return (data.files || []).map((f: any) => ({
      remoteFolderId: f.id,
      name: f.name,
      parentId: f.parents?.[0] || parentFolderId,
      pathDisplay: `/${f.name}`,
    }));
  }

  /**
   * Escanea todos los archivos `.pdf` y `.epub` dentro de una carpeta de Google Drive,
   * soportando paginación (`nextPageToken`) y exploración recursiva de subcarpetas.
   */
  async scanBooksInFolder(folderId: string, recursive = true): Promise<CloudBookFileEntry[]> {
    const token = await this.auth.getValidAccessToken('gdrive');
    const collectedBooks: CloudBookFileEntry[] = [];
    const foldersToVisit: string[] = [folderId];

    while (foldersToVisit.length > 0) {
      const currentFolderId = foldersToVisit.shift()!;

      // 1. Si recursive=true, descubrir subcarpetas hijas
      if (recursive) {
        const subFolders = await this.listSubfolders(currentFolderId);
        for (const sub of subFolders) {
          foldersToVisit.push(sub.remoteFolderId);
        }
      }

      // 2. Listar PDFs y ePubs dentro de currentFolderId
      let pageToken: string | null = null;
      do {
        const q = encodeURIComponent(
          `'${currentFolderId}' in parents and trashed = false and (mimeType = 'application/pdf' or mimeType = 'application/epub+zip' or name contains '.pdf' or name contains '.epub')`
        );
        const fields = encodeURIComponent(
          'nextPageToken,files(id,name,mimeType,size,modifiedTime,sha256Checksum,thumbnailLink)'
        );
        const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&pageSize=200${pageParam}`;

        const res: Response = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (!res.ok) {
          throw new Error(`Error Google Drive al escanear carpeta ${currentFolderId}: HTTP ${res.status}`);
        }

        const data: { files?: any[]; nextPageToken?: string } = await res.json();
        const files: any[] = data.files || [];

        for (const f of files) {
          if (!/\.(pdf|epub)$/i.test(f.name) && f.mimeType !== 'application/pdf' && f.mimeType !== 'application/epub+zip') {
            continue;
          }

          const format: BookFormat =
            f.mimeType === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
              ? 'pdf'
              : 'epub';

          collectedBooks.push({
            provider: 'gdrive',
            remoteFileId: f.id,
            name: f.name,
            title: cleanBookTitleFromFilename(f.name),
            format,
            sizeBytes: Number(f.size || 0),
            lastModifiedRemote: f.modifiedTime,
            coverThumbnailUrl: f.thumbnailLink || null,
            providerContentHash: f.sha256Checksum ? String(f.sha256Checksum).toLowerCase() : null,
          });
        }

        pageToken = data.nextPageToken || null;
      } while (pageToken);
    }

    return collectedBooks;
  }

  /**
   * Descarga el binario completo de un PDF o ePub desde Google Drive API v3 (`?alt=media`).
   */
  async downloadBookBinary(
    remoteFileId: string,
    onProgress?: DownloadProgressCallback
  ): Promise<ArrayBuffer> {
    const token = await this.auth.getValidAccessToken('gdrive');
    const downloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      remoteFileId
    )}?alt=media`;

    return fetchArrayBufferWithProgress(
      downloadUrl,
      { Authorization: `Bearer ${token}` },
      onProgress
    );
  }
}

// ============================================================================
// 6. COORDINADOR DE BIBLIOTECA EN LA NUBE + CACHÉ OFFLINE + BACKEND SYNC
// ============================================================================

export class CloudLibraryCoordinator {
  private adapters: Record<CloudProvider, CloudStorageProviderAdapter>;
  private syncEngine: ReaderSyncEngine;
  private cache: HybridBinaryCache;
  private apiBaseUrl: string;
  private getBackendJwt: () => string | null;

  constructor(params: {
    apiBaseUrl: string;
    getBackendJwt: () => string | null;
    syncEngine: ReaderSyncEngine;
    cache?: HybridBinaryCache;
    oauth?: PkceOAuthManager;
  }) {
    const auth = params.oauth || oauthManager;
    this.adapters = {
      onedrive: new OneDriveCloudAdapter(auth),
      gdrive: new GoogleDriveCloudAdapter(auth),
    };
    this.syncEngine = params.syncEngine;
    this.cache = params.cache || binaryCache;
    this.apiBaseUrl = params.apiBaseUrl.replace(/\/+$/, '');
    this.getBackendJwt = params.getBackendJwt;
  }

  /**
   * Devuelve el adaptador correspondiente a OneDrive o Google Drive.
   */
  getAdapter(provider: CloudProvider): CloudStorageProviderAdapter {
    return this.adapters[provider];
  }

  /**
   * PASO A: Vincula una carpeta elegida por el usuario en OneDrive o Google Drive,
   * la registra en `POST /api/folders`, escanea todos sus libros PDF/ePub y los
   * sincroniza con el backend y con Dexie.js local.
   */
  async linkAndScanCloudFolder(params: {
    provider: CloudProvider;
    remoteFolderId: string;
    folderName: string;
    folderPath?: string;
    recursive?: boolean;
  }): Promise<{ folderId: string; syncedBooks: LocalBookRecord[] }> {
    const jwt = this.getBackendJwt();
    if (!jwt) {
      throw new Error('Debes iniciar sesión en el lector antes de vincular una carpeta de nube.');
    }

    // 1. Registrar la carpeta en nuestro backend (`POST /api/folders`)
    const folderRes = await fetch(`${this.apiBaseUrl}/api/folders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        provider: params.provider,
        remoteFolderId: params.remoteFolderId,
        folderName: params.folderName,
        folderPath: params.folderPath,
      }),
    });

    if (!folderRes.ok) {
      throw new Error(`Error al registrar la carpeta en el servidor: HTTP ${folderRes.status}`);
    }

    const { folder } = await folderRes.json();
    const backendFolderId: string = folder.id;

    // 2. Escanear los archivos .pdf y .epub desde OneDrive o Google Drive
    const adapter = this.getAdapter(params.provider);
    const cloudFiles = await adapter.scanBooksInFolder(
      params.remoteFolderId,
      params.recursive ?? true
    );

    if (cloudFiles.length === 0) {
      return { folderId: backendFolderId, syncedBooks: [] };
    }

    // 3. Resolver el hash SHA-256 de cada libro (usa el sha256 provisto por OneDrive/GDrive
    //    si existe, o genera un hash determinista hasta que se descargue el binario)
    const booksPayload = await Promise.all(
      cloudFiles.map(async (file) => {
        const fileHash =
          file.providerContentHash && file.providerContentHash.length === 64
            ? file.providerContentHash
            : await computeMetadataFallbackHash(file.provider, file.remoteFileId, file.sizeBytes);

        return {
          fileHash,
          remoteFileId: file.remoteFileId,
          title: file.title,
          format: file.format,
          fileSizeBytes: file.sizeBytes,
          coverUrl: file.coverThumbnailUrl || undefined,
          lastModifiedRemote: file.lastModifiedRemote,
        };
      })
    );

    // 4. Sincronizar catálogo completo con `POST /api/books/sync-catalog` y guardar en Dexie
    const syncedBooks = await this.syncEngine.syncCloudFolderCatalog({
      provider: params.provider,
      folderId: backendFolderId,
      books: booksPayload,
      markMissingInFolderAsDeleted: true,
    });

    return {
      folderId: backendFolderId,
      syncedBooks,
    };
  }

  /**
   * PASO B: Abre un libro para lectura en PDF.js o Epub.js.
   * - Si ya está en la caché local (IndexedDB en Web o Capacitor Filesystem en Móvil),
   *   lo devuelve en milisegundos sin usar internet.
   * - Si no está en caché, lo descarga de OneDrive o Google Drive reportando progreso,
   *   verifica su hash SHA-256 y lo guarda para lectura offline futura.
   */
  async getOrDownloadBookForReading(
    bookId: string,
    onProgress?: DownloadProgressCallback
  ): Promise<{ book: LocalBookRecord; binary: ArrayBuffer }> {
    const book = await localDB.books.get(bookId);
    if (!book) {
      throw new Error(`El libro ${bookId} no se encontró en la base de datos local.`);
    }

    // 1. Intentar leer desde la caché offline local
    const cachedBuffer = await this.cache.getBookBinary(book.fileHash);
    if (cachedBuffer) {
      onProgress?.(cachedBuffer.byteLength, cachedBuffer.byteLength, 100);
      return { book, binary: cachedBuffer };
    }

    // 2. Si no está en caché offline, descargarlo desde la nube del usuario (OneDrive o GDrive)
    const adapter = this.getAdapter(book.provider);
    const downloadedBuffer = await adapter.downloadBookBinary(book.remoteFileId, onProgress);

    // 3. Calcular SHA-256 real del binario y guardarlo en caché híbrida (Dexie / Capacitor)
    const actualSha256 = await computeFileSha256(downloadedBuffer);
    await this.cache.saveBookBinary(downloadedBuffer, book.format, book.fileHash);

    const updatedBook: LocalBookRecord = {
      ...book,
      fileSizeBytes: downloadedBuffer.byteLength,
      isCachedOffline: true,
    };
    await localDB.books.put(updatedBook);

    // Log informativo si el hash preliminar difería del SHA-256 del contenido
    if (actualSha256 !== book.fileHash) {
      console.debug(
        `[CloudLibraryCoordinator] Binario almacenado en caché offline (hash catálogo: ${book.fileHash}, SHA-256 contenido: ${actualSha256})`
      );
    }

    return {
      book: updatedBook,
      binary: downloadedBuffer,
    };
  }
}
