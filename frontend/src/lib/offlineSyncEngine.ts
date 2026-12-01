/**
 * ============================================================================
 * MÓDULO 2: MOTOR DE CACHÉ OFFLINE HÍBRIDO (Web IndexedDB + Móvil Capacitor),
 * HASH SHA-256 Y SINCRONIZACIÓN MULTI-DISPOSITIVO CON COLA OFFLINE
 * ============================================================================
 *
 * INSTALACIÓN EN EL FRONTEND (Next.js + Capacitor):
 *   npm install dexie @capacitor/core @capacitor/filesystem @capacitor/network
 *
 * ARQUITECTURA DE ESTE MÓDULO:
 *   1. Base de datos local IndexedDB con Dexie.js (metadatos, estados, cola
 *      de sincronización offline, anotaciones y blobs binarios en Web).
 *   2. Almacenamiento binario híbrido (`HybridBinaryCache`):
 *      - En Navegador Web / PWA: guarda y lee el ArrayBuffer en IndexedDB.
 *      - En Android / iOS nativo (Capacitor): guarda y lee el archivo físico
 *        en `Directory.Data` mediante `@capacitor/filesystem` para no saturar
 *        la memoria del WebView con PDFs/ePubs de gran tamaño.
 *   3. Cálculo de hash criptográfico (`computeFileSha256`) con Web Crypto API
 *      nativa (`crypto.subtle.digest('SHA-256', buffer)`) para identificar cada
 *      libro aunque el usuario lo renombre o lo mueva de carpeta en OneDrive/GDrive.
 *   4. Motor de sincronización (`ReaderSyncEngine`):
 *      - Guardado local instantáneo (Optimistic UI) con debounce de 2.5s al backend.
 *      - Cola persistente offline (`offlineQueue`) que se vacía automáticamente
 *        al recuperar la conexión usando `POST /api/books/sync-offline-queue`.
 *      - Detección y resolución de conflictos HTTP 409 (`NEWER_STATE_ON_SERVER`).
 */

import Dexie, { Table } from 'dexie';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

// ============================================================================
// 1. TIPOS Y CONTRATOS DE DATOS (Alineados 1:1 con server.ts)
// ============================================================================

export type CloudProvider = 'onedrive' | 'gdrive';
export type BookFormat = 'pdf' | 'epub';
export type ReadingStatus = 'unread' | 'reading' | 'completed' | 'dropped';

export interface LocalBookRecord {
  id: string; // UUID asignado por el backend (o temporal antes del primer sync)
  fileHash: string; // SHA-256 hexadecimal (64 caracteres)
  provider: CloudProvider;
  remoteFileId: string;
  folderId?: string | null;
  title: string;
  author: string;
  format: BookFormat;
  fileSizeBytes: number;
  totalPages?: number | null;
  coverUrl?: string | null;
  lastModifiedRemote?: string | null;
  // Estado de lectura integrado localmente para consultas rápidas
  status: ReadingStatus;
  progressPercent: number;
  lastLocation: string; // Número de página en PDF ("42") o EPUB CFI ("epubcfi(/6/14!...)")
  rating?: number | null; // 1 a 5 estrellas
  tags: string[];
  collections: string[];
  notes?: string | null;
  lastDeviceId?: string;
  updatedAt: string; // ISO 8601 timestamp
  isCachedOffline: boolean; // Indica si el binario PDF/ePub está descargado en el dispositivo
}

export interface BinaryBlobRecord {
  fileHash: string; // Primary Key
  format: BookFormat;
  byteLength: number;
  data?: ArrayBuffer; // Usado cuando corre en Navegador Web (IndexedDB)
  nativeFilePath?: string; // Usado cuando corre en iOS/Android (Capacitor Filesystem)
  lastAccessedAt: number; // Timestamp en ms para limpieza LRU de caché
}

export interface OfflineQueueItem {
  bookId: string; // Primary Key (se fusionan cambios repetidos al mismo libro mientras está offline)
  status?: ReadingStatus;
  progressPercent?: number;
  lastLocation?: string;
  rating?: number | null;
  tags?: string[];
  collections?: string[];
  notes?: string | null;
  deviceId: string;
  clientUpdatedAt: string;
  forceOverwrite?: boolean;
}

export interface LocalAnnotationRecord {
  id: string;
  bookId: string;
  location: string;
  highlightedText?: string;
  note?: string;
  color: string;
  createdAt: string;
  pendingSync?: boolean;
}

export interface ReadingStateUpdateInput {
  status?: ReadingStatus;
  progressPercent?: number;
  lastLocation?: string;
  rating?: number | null;
  tags?: string[];
  collections?: string[];
  notes?: string | null;
  forceOverwrite?: boolean;
}

export interface ServerConflictPayload {
  bookId: string;
  localState: LocalBookRecord;
  serverState: {
    bookId: string;
    status: ReadingStatus;
    progressPercent: number;
    lastLocation: string;
    rating: number | null;
    tags: string[];
    collections: string[];
    notes: string | null;
    lastDeviceId?: string;
    updatedAt: string;
  };
}

// ============================================================================
// 2. BASE DE DATOS LOCAL INDEXEDDB (Dexie.js)
// ============================================================================

export class CloudReaderLocalDB extends Dexie {
  books!: Table<LocalBookRecord, string>;
  binaries!: Table<BinaryBlobRecord, string>;
  offlineQueue!: Table<OfflineQueueItem, string>;
  annotations!: Table<LocalAnnotationRecord, string>;

  constructor() {
    super('CloudReaderLocalDB');

    this.version(1).stores({
      // Índices para búsqueda instantánea offline por hash, estado, nube, formato y etiquetas (multiEntry: *tags)
      books: 'id, &fileHash, provider, remoteFileId, folderId, status, format, rating, *tags, *collections, updatedAt, isCachedOffline',
      binaries: 'fileHash, lastAccessedAt, byteLength',
      offlineQueue: 'bookId, clientUpdatedAt',
      annotations: 'id, bookId, location, pendingSync',
    });
  }
}

export const localDB = new CloudReaderLocalDB();

// ============================================================================
// 3. UTILIDADES CRIPTOGRÁFICAS (SHA-256) Y CONVERSIÓN BASE64 / ARRAYBUFFER
// ============================================================================

/**
 * Calcula el hash SHA-256 (64 caracteres hex) del archivo PDF o ePub completo.
 * Utiliza Web Crypto API nativa (soportada en todos los navegadores modernos y WebViews de Capacitor).
 */
export async function computeFileSha256(input: ArrayBuffer | Blob): Promise<string> {
  const buffer = input instanceof Blob ? await input.arrayBuffer() : input;
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Genera un hash preliminar determinista a partir de metadatos cuando el usuario
 * apenas lista una carpeta con cientos de libros y aún no ha descargado el binario completo.
 * Cuando el usuario abre el libro por primera vez, se reemplaza por el SHA-256 real del binario.
 */
export async function computeMetadataFallbackHash(
  provider: CloudProvider,
  remoteFileId: string,
  fileSizeBytes: number
): Promise<string> {
  const raw = `${provider}:${remoteFileId}:${fileSizeBytes}`;
  const encoded = new TextEncoder().encode(raw);
  return computeFileSha256(encoded.buffer as ArrayBuffer);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000; // 32KB por bloque para evitar Maximum Call Stack Size Exceeded en libros grandes
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const cleanBase64 = base64.includes(',') ? base64.split(',')[1] : base64;
  const binaryString = atob(cleanBase64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Obtiene o genera un identificador único persistente para el dispositivo actual
 * (sirve para saber si la última lectura se hizo desde "Web-Desktop" o "Android-Phone").
 */
export function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'server-ssr';
  const STORAGE_KEY = 'cloud_reader_device_id';
  let deviceId = localStorage.getItem(STORAGE_KEY);
  if (!deviceId) {
    const platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
    const randomSuffix = crypto.randomUUID().slice(0, 8);
    deviceId = `${platform}-${randomSuffix}`;
    localStorage.setItem(STORAGE_KEY, deviceId);
  }
  return deviceId;
}

// ============================================================================
// 4. SERVICIO DE CACHÉ BINARIO HÍBRIDO (IndexedDB en Web / Filesystem en Móvil)
// ============================================================================

export class HybridBinaryCache {
  private readonly folderName = 'cached_books';

  /**
   * Indica si estamos corriendo dentro de un contenedor nativo iOS o Android de Capacitor.
   */
  private isNativeMobile(): boolean {
    return Capacitor.isNativePlatform();
  }

  /**
   * Guarda el binario de un PDF o ePub en el dispositivo para lectura offline instantánea.
   * También calcula y devuelve su hash SHA-256 real.
   */
  async saveBookBinary(
    blobOrBuffer: Blob | ArrayBuffer,
    format: BookFormat,
    knownHash?: string
  ): Promise<{ fileHash: string; byteLength: number }> {
    const buffer = blobOrBuffer instanceof Blob ? await blobOrBuffer.arrayBuffer() : blobOrBuffer;
    const fileHash = knownHash || (await computeFileSha256(buffer));
    const byteLength = buffer.byteLength;

    if (this.isNativeMobile()) {
      const relativePath = `${this.folderName}/${fileHash}.${format}`;
      const base64Data = arrayBufferToBase64(buffer);

      await Filesystem.writeFile({
        path: relativePath,
        data: base64Data,
        directory: Directory.Data,
        recursive: true,
      });

      await localDB.binaries.put({
        fileHash,
        format,
        byteLength,
        nativeFilePath: relativePath,
        lastAccessedAt: Date.now(),
      });
    } else {
      // En navegador Web guardamos el ArrayBuffer directamente en IndexedDB (Dexie)
      await localDB.binaries.put({
        fileHash,
        format,
        byteLength,
        data: buffer,
        lastAccessedAt: Date.now(),
      });
    }

    // Marcar el libro como disponible offline en la tabla local de libros
    await localDB.books.where('fileHash').equals(fileHash).modify({ isCachedOffline: true });

    return { fileHash, byteLength };
  }

  /**
   * Recupera el binario de un libro desde la caché local (IndexedDB o Capacitor Filesystem).
   * Devuelve `null` si el libro no está en caché offline.
   */
  async getBookBinary(fileHash: string): Promise<ArrayBuffer | null> {
    const meta = await localDB.binaries.get(fileHash);
    if (!meta) return null;

    // Actualizar timestamp de último acceso para política LRU
    await localDB.binaries.update(fileHash, { lastAccessedAt: Date.now() });

    if (this.isNativeMobile() && meta.nativeFilePath) {
      try {
        const fileResult = await Filesystem.readFile({
          path: meta.nativeFilePath,
          directory: Directory.Data,
        });
        const base64String =
          typeof fileResult.data === 'string'
            ? fileResult.data
            : await fileResult.data.text();
        return base64ToArrayBuffer(base64String);
      } catch (err) {
        // Si el sistema operativo móvil limpió el archivo, actualizamos el registro
        await this.removeBookBinary(fileHash);
        return null;
      }
    }

    return meta.data || null;
  }

  /**
   * Verifica si un libro ya está descargado y disponible para lectura sin internet.
   */
  async hasBookOffline(fileHash: string): Promise<boolean> {
    const count = await localDB.binaries.where('fileHash').equals(fileHash).count();
    return count > 0;
  }

  /**
   * Elimina el archivo binario local de un libro (liberando espacio) sin borrar su progreso ni notas.
   */
  async removeBookBinary(fileHash: string): Promise<void> {
    const meta = await localDB.binaries.get(fileHash);
    if (meta && this.isNativeMobile() && meta.nativeFilePath) {
      try {
        await Filesystem.deleteFile({
          path: meta.nativeFilePath,
          directory: Directory.Data,
        });
      } catch {
        // Ignorar si ya no existía en disco
      }
    }
    await localDB.binaries.delete(fileHash);
    await localDB.books.where('fileHash').equals(fileHash).modify({ isCachedOffline: false });
  }

  /**
   * Limpia automáticamente los libros menos usados (LRU) si la caché supera el límite en MB
   * (por ejemplo, mantener máximo 1.5 GB en caché local).
   */
  async enforceMaxCacheSizeMB(maxMegabytes = 1500): Promise<number> {
    const maxBytes = maxMegabytes * 1024 * 1024;
    const allBinaries = await localDB.binaries.orderBy('lastAccessedAt').toArray();

    let totalBytes = allBinaries.reduce((acc, item) => acc + item.byteLength, 0);
    let evictedCount = 0;

    for (const item of allBinaries) {
      if (totalBytes <= maxBytes) break;
      await this.removeBookBinary(item.fileHash);
      totalBytes -= item.byteLength;
      evictedCount++;
    }

    return evictedCount;
  }

  /**
   * Devuelve estadísticas de uso de almacenamiento offline para mostrar en Ajustes.
   */
  async getCacheStats(): Promise<{ cachedBooksCount: number; totalBytes: number; totalMB: number }> {
    const allBinaries = await localDB.binaries.toArray();
    const totalBytes = allBinaries.reduce((acc, item) => acc + item.byteLength, 0);
    return {
      cachedBooksCount: allBinaries.length,
      totalBytes,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    };
  }
}

export const binaryCache = new HybridBinaryCache();

// ============================================================================
// 5. MOTOR DE SINCRONIZACIÓN CON BACKEND Y COLA OFFLINE (ReaderSyncEngine)
// ============================================================================

export interface SyncEngineOptions {
  apiBaseUrl: string; // Ej: "http://localhost:4000" o "https://tu-api.up.railway.app"
  getAuthToken: () => string | null;
  debounceMs?: number; // Por defecto 2500 ms al cambiar de página
  onConflictDetected?: (conflict: ServerConflictPayload) => void;
  onSyncStatusChange?: (status: 'idle' | 'syncing' | 'offline' | 'error') => void;
}

export class ReaderSyncEngine {
  private apiBaseUrl: string;
  private getAuthToken: () => string | null;
  private debounceMs: number;
  private onConflictDetected?: (conflict: ServerConflictPayload) => void;
  private onSyncStatusChange?: (status: 'idle' | 'syncing' | 'offline' | 'error') => void;
  private debounceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private isFlushingQueue = false;

  constructor(options: SyncEngineOptions) {
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.getAuthToken = options.getAuthToken;
    this.debounceMs = options.debounceMs ?? 2500;
    this.onConflictDetected = options.onConflictDetected;
    this.onSyncStatusChange = options.onSyncStatusChange;

    // Escuchar eventos de reconexión a internet para vaciar la cola offline automáticamente
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.flushOfflineQueue().catch(console.error);
      });
    }
  }

  private getHeaders(): HeadersInit {
    const token = this.getAuthToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  /**
   * 1. DESCARGAR BIBLIOTECA COMPLETA DESDE EL SERVIDOR AL DISPOSITIVO
   * Se llama al abrir la aplicación en Web o Móvil para hidratar Dexie.js
   * conservando la bandera `isCachedOffline` de los libros ya descargados en este dispositivo.
   */
  async pullLibraryFromServer(): Promise<LocalBookRecord[]> {
    // Primero vaciamos cualquier cambio pendiente en la cola offline
    await this.flushOfflineQueue();

    this.onSyncStatusChange?.('syncing');
    try {
      const res = await fetch(`${this.apiBaseUrl}/api/library?limit=200`, {
        method: 'GET',
        headers: this.getHeaders(),
      });

      if (!res.ok) {
        throw new Error(`Error HTTP ${res.status} al obtener la biblioteca`);
      }

      const data = await res.json();
      const serverItems: any[] = data.items || [];

      // Consultar qué hashes tienen su binario descargado en este dispositivo
      const cachedHashes = new Set(await localDB.binaries.toCollection().primaryKeys());

      const mergedRecords: LocalBookRecord[] = serverItems.map((item) => ({
        id: item.id,
        fileHash: item.fileHash,
        provider: item.provider,
        remoteFileId: item.remoteFileId,
        folderId: item.folderId,
        title: item.title,
        author: item.author || 'Autor desconocido',
        format: item.format,
        fileSizeBytes: Number(item.fileSizeBytes || 0),
        totalPages: item.totalPages,
        coverUrl: item.coverUrl,
        status: item.status,
        progressPercent: Number(item.progressPercent || 0),
        lastLocation: String(item.lastLocation || '1'),
        rating: item.rating,
        tags: Array.isArray(item.tags) ? item.tags : [],
        collections: Array.isArray(item.collections) ? item.collections : [],
        notes: item.notes,
        lastDeviceId: item.lastDeviceId,
        updatedAt: item.updatedAt,
        isCachedOffline: cachedHashes.has(item.fileHash),
      }));

      await localDB.books.bulkPut(mergedRecords);
      this.onSyncStatusChange?.('idle');
      return mergedRecords;
    } catch (err) {
      // Si no hay conexión, devolvemos la biblioteca guardada en Dexie.js
      this.onSyncStatusChange?.(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'error');
      return localDB.books.orderBy('updatedAt').reverse().toArray();
    }
  }

  /**
   * 2. SINCRONIZAR CATÁLOGO DE ARCHIVOS DETECTADOS EN ONEDRIVE O GOOGLE DRIVE
   * Envía los archivos encontrados en la carpeta de la nube a `POST /api/books/sync-catalog`
   * y actualiza la base local IndexedDB.
   */
  async syncCloudFolderCatalog(params: {
    provider: CloudProvider;
    folderId?: string;
    books: Array<{
      fileHash: string;
      remoteFileId: string;
      title: string;
      author?: string;
      format: BookFormat;
      fileSizeBytes?: number;
      totalPages?: number;
      coverUrl?: string;
      lastModifiedRemote?: string;
    }>;
    markMissingInFolderAsDeleted?: boolean;
  }): Promise<LocalBookRecord[]> {
    this.onSyncStatusChange?.('syncing');

    const res = await fetch(`${this.apiBaseUrl}/api/books/sync-catalog`, {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({
        folderId: params.folderId,
        provider: params.provider,
        markMissingInFolderAsDeleted: params.markMissingInFolderAsDeleted ?? false,
        books: params.books.map((b) => ({
          ...b,
          provider: params.provider,
          folderId: params.folderId,
        })),
      }),
    });

    if (!res.ok) {
      this.onSyncStatusChange?.('error');
      throw new Error(`Error al sincronizar catálogo de ${params.provider}: HTTP ${res.status}`);
    }

    const data = await res.json();
    const cachedHashes = new Set(await localDB.binaries.toCollection().primaryKeys());

    const localRecords: LocalBookRecord[] = (data.books || []).map((b: any) => ({
      id: b.id,
      fileHash: b.file_hash,
      provider: b.provider,
      remoteFileId: b.remote_file_id,
      folderId: b.folder_id,
      title: b.title,
      author: b.author || 'Autor desconocido',
      format: b.format,
      fileSizeBytes: Number(b.file_size_bytes || 0),
      totalPages: b.total_pages,
      coverUrl: b.cover_url,
      status: b.readingState?.status || 'unread',
      progressPercent: Number(b.readingState?.progress_percent || 0),
      lastLocation: String(b.readingState?.last_location || '1'),
      rating: b.readingState?.rating ?? null,
      tags: b.readingState?.tags || [],
      collections: b.readingState?.collections || [],
      notes: b.readingState?.notes ?? null,
      lastDeviceId: b.readingState?.last_device_id,
      updatedAt: b.readingState?.updated_at || b.updated_at,
      isCachedOffline: cachedHashes.has(b.file_hash),
    }));

    await localDB.books.bulkPut(localRecords);
    this.onSyncStatusChange?.('idle');
    return localRecords;
  }

  /**
   * 3. GUARDAR PROGRESO DE LECTURA, CALIFICACIÓN (1-5) O ETIQUETAS (Optimistic + Debounce + Offline Queue)
   * - Actualiza Dexie.js en <5ms para que la UI responda al instante.
   * - Registra el cambio en `offlineQueue` por si el usuario cierra la app o pierde conexión.
   * - Aplica un debounce (2.5s por defecto) antes de hacer `PATCH /api/books/:bookId/state`.
   */
  async updateBookReadingState(
    bookId: string,
    patch: ReadingStateUpdateInput,
    immediate = false
  ): Promise<LocalBookRecord | undefined> {
    const existing = await localDB.books.get(bookId);
    if (!existing) return undefined;

    const nowIso = new Date().toISOString();
    const deviceId = getOrCreateDeviceId();

    // Auto-calcular estado si el usuario llegó al 100% o empezó a leer
    let nextStatus = patch.status ?? existing.status;
    if (patch.progressPercent !== undefined && patch.status === undefined) {
      if (patch.progressPercent >= 100) {
        nextStatus = 'completed';
      } else if (patch.progressPercent > 0 && existing.status === 'unread') {
        nextStatus = 'reading';
      }
    }

    const updatedLocal: LocalBookRecord = {
      ...existing,
      status: nextStatus,
      progressPercent: patch.progressPercent ?? existing.progressPercent,
      lastLocation: patch.lastLocation ?? existing.lastLocation,
      rating: patch.rating !== undefined ? patch.rating : existing.rating,
      tags: patch.tags ?? existing.tags,
      collections: patch.collections ?? existing.collections,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      lastDeviceId: deviceId,
      updatedAt: nowIso,
    };

    // 1. Guardar instantáneamente en IndexedDB local
    await localDB.books.put(updatedLocal);

    // 2. Fusión atómica en la cola offline por si se corta la conexión antes del debounce
    const existingQueueItem = await localDB.offlineQueue.get(bookId);
    const queueItem: OfflineQueueItem = {
      bookId,
      status: updatedLocal.status,
      progressPercent: updatedLocal.progressPercent,
      lastLocation: updatedLocal.lastLocation,
      rating: updatedLocal.rating,
      tags: updatedLocal.tags,
      collections: updatedLocal.collections,
      notes: updatedLocal.notes,
      deviceId,
      clientUpdatedAt: nowIso,
      forceOverwrite: patch.forceOverwrite ?? existingQueueItem?.forceOverwrite ?? false,
    };
    await localDB.offlineQueue.put(queueItem);

    // 3. Programar envío al servidor backend (con debounce al pasar páginas, o inmediato al calificar/cerrar)
    const prevTimer = this.debounceTimers.get(bookId);
    if (prevTimer) clearTimeout(prevTimer);

    if (immediate) {
      await this.pushSingleStateToServer(bookId);
    } else {
      const timer = setTimeout(() => {
        this.pushSingleStateToServer(bookId).catch(console.error);
      }, this.debounceMs);
      this.debounceTimers.set(bookId, timer);
    }

    return updatedLocal;
  }

  /**
   * Envía el cambio pendiente de un libro a `PATCH /api/books/:bookId/state`.
   * Si hay un conflicto 409 (otro dispositivo guardó una página más reciente),
   * dispara el callback `onConflictDetected` para que la UI pregunte al usuario.
   */
  private async pushSingleStateToServer(bookId: string): Promise<void> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.onSyncStatusChange?.('offline');
      return;
    }

    const queueItem = await localDB.offlineQueue.get(bookId);
    if (!queueItem) return;

    this.onSyncStatusChange?.('syncing');

    try {
      const res = await fetch(`${this.apiBaseUrl}/api/books/${bookId}/state`, {
        method: 'PATCH',
        headers: this.getHeaders(),
        body: JSON.stringify({
          status: queueItem.status,
          progressPercent: queueItem.progressPercent,
          lastLocation: queueItem.lastLocation,
          rating: queueItem.rating,
          tags: queueItem.tags,
          collections: queueItem.collections,
          notes: queueItem.notes,
          deviceId: queueItem.deviceId,
          clientUpdatedAt: queueItem.clientUpdatedAt,
          forceOverwrite: queueItem.forceOverwrite ?? false,
        }),
      });

      if (res.status === 409) {
        // Conflicto detectado: el servidor tiene una ubicación de lectura más reciente
        const conflictData = await res.json();
        const localState = await localDB.books.get(bookId);
        await localDB.offlineQueue.delete(bookId);
        this.onSyncStatusChange?.('idle');

        if (localState && conflictData.serverState && this.onConflictDetected) {
          this.onConflictDetected({
            bookId,
            localState,
            serverState: conflictData.serverState,
          });
        }
        return;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} al sincronizar estado del libro ${bookId}`);
      }

      const { state } = await res.json();

      // Confirmado por el servidor: quitamos de la cola offline y actualizamos timestamp oficial
      await localDB.offlineQueue.delete(bookId);
      await localDB.books.update(bookId, {
        updatedAt: state.updatedAt,
      });

      this.onSyncStatusChange?.('idle');
    } catch (err) {
      // Queda guardado de forma segura en `localDB.offlineQueue` para el próximo intento
      this.onSyncStatusChange?.('offline');
    }
  }

  /**
   * 4. VACIAR LA COLA OFFLINE EN LOTE (`POST /api/books/sync-offline-queue`)
   * Se ejecuta automáticamente cuando el móvil o navegador recupera conexión a internet.
   */
  async flushOfflineQueue(): Promise<{ appliedCount: number; conflictsCount: number }> {
    if (this.isFlushingQueue) return { appliedCount: 0, conflictsCount: 0 };
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.onSyncStatusChange?.('offline');
      return { appliedCount: 0, conflictsCount: 0 };
    }

    const pendingItems = await localDB.offlineQueue.toArray();
    if (pendingItems.length === 0) return { appliedCount: 0, conflictsCount: 0 };

    this.isFlushingQueue = true;
    this.onSyncStatusChange?.('syncing');

    try {
      const res = await fetch(`${this.apiBaseUrl}/api/books/sync-offline-queue`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({
          updates: pendingItems,
        }),
      });

      if (!res.ok) {
        throw new Error(`Error HTTP ${res.status} al vaciar cola offline`);
      }

      const result = await res.json();
      const appliedIds: string[] = result.appliedBookIds || [];
      const conflicts: any[] = result.conflicts || [];

      // Eliminar de la cola local todos los elementos procesados
      await localDB.offlineQueue.bulkDelete([
        ...appliedIds,
        ...conflicts.map((c) => c.bookId),
      ]);

      // Si hubo conflictos donde el servidor tenía un estado más nuevo, actualizar la copia local
      for (const conflict of conflicts) {
        await localDB.books.update(conflict.bookId, {
          lastLocation: conflict.serverLastLocation,
          progressPercent: conflict.serverProgressPercent,
          updatedAt: conflict.serverUpdatedAt,
        });
      }

      this.onSyncStatusChange?.('idle');
      return {
        appliedCount: appliedIds.length,
        conflictsCount: conflicts.length,
      };
    } catch (err) {
      this.onSyncStatusChange?.('offline');
      return { appliedCount: 0, conflictsCount: 0 };
    } finally {
      this.isFlushingQueue = false;
    }
  }

  /**
   * 5. RESOLVER UN CONFLICTO ENTRE DISPOSITIVOS (Aceptar servidor o forzar local)
   */
  async resolveReadingConflict(
    bookId: string,
    choice: 'use_server' | 'keep_local',
    serverState?: ServerConflictPayload['serverState']
  ): Promise<LocalBookRecord | undefined> {
    if (choice === 'use_server' && serverState) {
      await localDB.books.update(bookId, {
        status: serverState.status,
        progressPercent: serverState.progressPercent,
        lastLocation: serverState.lastLocation,
        rating: serverState.rating,
        tags: serverState.tags,
        collections: serverState.collections,
        notes: serverState.notes,
        lastDeviceId: serverState.lastDeviceId,
        updatedAt: serverState.updatedAt,
      });
      await localDB.offlineQueue.delete(bookId);
      return localDB.books.get(bookId);
    }

    // Si el usuario elige conservar la página de su dispositivo actual, forzamos la sobrescritura
    const localBook = await localDB.books.get(bookId);
    if (!localBook) return undefined;

    return this.updateBookReadingState(
      bookId,
      {
        status: localBook.status,
        progressPercent: localBook.progressPercent,
        lastLocation: localBook.lastLocation,
        rating: localBook.rating,
        tags: localBook.tags,
        collections: localBook.collections,
        notes: localBook.notes,
        forceOverwrite: true,
      },
      true // envío inmediato
    );
  }
}