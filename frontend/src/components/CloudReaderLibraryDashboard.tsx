/**
 * ============================================================================
 * MÓDULO 5: INTERFAZ PRINCIPAL DE LA BIBLIOTECA (Estantería, Filtros por
 * Estado / Formato / Nube / Etiquetas / Colecciones / Calificación, Editor
 * de Metadatos y Explorador Interactivo de Carpetas de OneDrive y Google Drive)
 * ============================================================================
 *
 * ARQUITECTURA DE ESTE MÓDULO:
 *   1. `CloudReaderLibraryDashboard`: Pantalla principal de la aplicación (Web y Móvil)
 *      que integra los Módulos 2 (`offlineSyncEngine.ts`), 3 (`cloudAdapters.ts`)
 *      y 4 (`UnifiedBookReader.tsx`).
 *   2. Barra lateral y panel de clasificación:
 *      - Filtros combinables por estado (`unread`, `reading`, `completed`, `dropped`),
 *        proveedor (`onedrive`, `gdrive`), formato (`pdf`, `epub`), calificación mínima
 *        (1 a 5 estrellas), etiquetas (`tags`), colecciones (`collections`) y búsqueda
 *        instantánea por título, autor o notas.
 *      - Indicador en tiempo real del estado de sincronización (`idle`, `syncing`,
 *        `offline`, `error`) y uso de memoria de la caché offline con limpieza en un clic.
 *   3. Tarjetas de libro (`BookCard`):
 *      - Muestran formato, nube de origen, insignia de disponibilidad Offline,
 *        barra de progreso porcentual, calificación interactiva de 1 a 5 estrellas
 *        y etiquetas clicables.
 *   4. Modal `CloudFolderPickerModal`:
 *      - Permite iniciar sesión con OAuth 2.0 + PKCE en Microsoft OneDrive o Google Drive,
 *        navegar interactivamente por el árbol de carpetas de la nube del usuario y
 *        vincular cualquier carpeta para indexar sus PDFs y ePubs automáticamente.
 *   5. Modal `BookMetadataEditorModal`:
 *      - Permite clasificar el libro agregando o quitando etiquetas, colecciones,
 *        estado de lectura, calificación y notas personales.
 */

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookFormat,
  CloudProvider,
  LocalBookRecord,
  ReaderSyncEngine,
  ReadingStatus,
  ServerConflictPayload,
  binaryCache,
  localDB,
} from '../lib/offlineSyncEngine';
import {
  CloudFolderEntry,
  CloudLibraryCoordinator,
  oauthManager,
} from '../lib/cloudAdapters';
import { UnifiedBookReader } from './UnifiedBookReader';

// ============================================================================
// 1. CONSTANTES Y ETIQUETAS DE ESTADO EN ESPAÑOL
// ============================================================================

const STATUS_LABELS: Record<ReadingStatus, { label: string; badgeBg: string; badgeText: string }> = {
  unread: { label: 'Por leer', badgeBg: '#E2E8F0', badgeText: '#334155' },
  reading: { label: 'Leyendo', badgeBg: '#DBEAFE', badgeText: '#1D4ED8' },
  completed: { label: 'Terminado', badgeBg: '#DCFCE7', badgeText: '#15803D' },
  dropped: { label: 'Pausado', badgeBg: '#FEE2E2', badgeText: '#B91C1C' },
};

export interface CloudReaderLibraryProps {
  apiBaseUrl?: string;
}

// ============================================================================
// 2. COMPONENTE PRINCIPAL: CloudReaderLibraryDashboard
// ============================================================================

export const CloudReaderLibraryDashboard: React.FC<CloudReaderLibraryProps> = ({
  apiBaseUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000',
}) => {
  // Autenticación con el backend propio (JWT)
  const [backendToken, setBackendToken] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('cloud_reader_backend_jwt');
    }
    return null;
  });
  const [userEmail, setUserEmail] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('cloud_reader_user_email') || '';
    }
    return '';
  });

  // Catálogo local hidratado desde Dexie.js + Servidor
  const [books, setBooks] = useState<LocalBookRecord[]>([]);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'offline' | 'error'>('idle');
  const [cacheStats, setCacheStats] = useState<{ cachedBooksCount: number; totalMB: number }>({
    cachedBooksCount: 0,
    totalMB: 0,
  });

  // Filtros de clasificación de la biblioteca
  const [selectedStatus, setSelectedStatus] = useState<ReadingStatus | 'all'>('all');
  const [selectedProvider, setSelectedProvider] = useState<CloudProvider | 'all'>('all');
  const [selectedFormat, setSelectedFormat] = useState<BookFormat | 'all'>('all');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedCollection, setSelectedCollection] = useState<string | null>(null);
  const [minRating, setMinRating] = useState<number>(0);
  const [onlyOfflineCached, setOnlyOfflineCached] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'updatedAt' | 'title' | 'rating' | 'progressPercent'>('updatedAt');

  // Libros abiertos, modales y conflictos
  const [activeReadingBookId, setActiveReadingBookId] = useState<string | null>(null);
  const [editingBook, setEditingBook] = useState<LocalBookRecord | null>(null);
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState<boolean>(false);
  const [folderPickerInitialProvider, setFolderPickerInitialProvider] = useState<CloudProvider>('gdrive');
  const [pendingOpenFolderPicker, setPendingOpenFolderPicker] = useState<boolean>(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [activeConflict, setActiveConflict] = useState<ServerConflictPayload | null>(null);

  // Referencia estable para obtener el token JWT actual
  const tokenRef = useRef<string | null>(backendToken);
  useEffect(() => {
    tokenRef.current = backendToken;
  }, [backendToken]);

  const handleRequestOpenFolderPicker = useCallback(
    (preferredProvider?: CloudProvider) => {
      if (preferredProvider) {
        setFolderPickerInitialProvider(preferredProvider);
      }
      if (!tokenRef.current) {
        setPendingOpenFolderPicker(true);
        setIsAuthModalOpen(true);
        return;
      }
      setIsFolderPickerOpen(true);
    },
    []
  );

  const getAuthToken = useCallback(() => tokenRef.current, []);

  // Instanciar el motor de sincronización (Módulo 2) y el coordinador de nubes (Módulo 3)
  const syncEngine = useMemo(
    () =>
      new ReaderSyncEngine({
        apiBaseUrl,
        getAuthToken,
        debounceMs: 2500,
        onConflictDetected: (conflict) => setActiveConflict(conflict),
        onSyncStatusChange: (status) => setSyncStatus(status),
      }),
    [apiBaseUrl, getAuthToken]
  );

  const coordinator = useMemo(
    () =>
      new CloudLibraryCoordinator({
        apiBaseUrl,
        getBackendJwt: getAuthToken,
        syncEngine,
        cache: binaryCache,
        oauth: oauthManager,
      }),
    [apiBaseUrl, getAuthToken, syncEngine]
  );

  // Refrescar libros desde Dexie.js y estadísticas de caché offline
  const refreshLocalState = useCallback(async () => {
    const localBooks = await localDB.books.toArray();
    setBooks(localBooks);
    const stats = await binaryCache.getCacheStats();
    setCacheStats({ cachedBooksCount: stats.cachedBooksCount, totalMB: stats.totalMB });
  }, []);

  // Al iniciar (o cambiar sesión JWT), cargar primero Dexie.js al instante, sincronizar biblioteca y conexiones de nube
  useEffect(() => {
    refreshLocalState();
    if (backendToken) {
      oauthManager.hydrateFromBackend().catch(() => {});
      syncEngine
        .pullLibraryFromServer()
        .then((serverBooks) => {
          setBooks(serverBooks);
          return binaryCache.getCacheStats();
        })
        .then((stats) => {
          setCacheStats({ cachedBooksCount: stats.cachedBooksCount, totalMB: stats.totalMB });
        })
        .catch(() => {});
    }
  }, [backendToken, syncEngine, refreshLocalState]);

  // Reabrir automáticamente el selector de carpetas al volver de /auth/callback?openPicker=...
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const openPicker = params.get('openPicker');
    if (openPicker === 'gdrive' || openPicker === 'onedrive') {
      setFolderPickerInitialProvider(openPicker);
      if (tokenRef.current) {
        setIsFolderPickerOpen(true);
      } else {
        setPendingOpenFolderPicker(true);
        setIsAuthModalOpen(true);
      }
      params.delete('openPicker');
      const nextUrl = params.toString()
        ? `${window.location.pathname}?${params.toString()}`
        : window.location.pathname;
      window.history.replaceState({}, '', nextUrl);
    }
  }, []);

  // Extraer todas las etiquetas y colecciones únicas con sus conteos para la barra lateral
  const { allTags, allCollections, statusCounts } = useMemo(() => {
    const tagMap = new Map<string, number>();
    const colMap = new Map<string, number>();
    const counts: Record<ReadingStatus | 'all', number> = {
      all: books.length,
      unread: 0,
      reading: 0,
      completed: 0,
      dropped: 0,
    };

    for (const b of books) {
      counts[b.status] = (counts[b.status] || 0) + 1;
      for (const t of b.tags || []) {
        tagMap.set(t, (tagMap.get(t) || 0) + 1);
      }
      for (const c of b.collections || []) {
        colMap.set(c, (colMap.get(c) || 0) + 1);
      }
    }

    return {
      allTags: Array.from(tagMap.entries()).sort((a, b) => b[1] - a[1]),
      allCollections: Array.from(colMap.entries()).sort((a, b) => b[1] - a[1]),
      statusCounts: counts,
    };
  }, [books]);

  // Filtrar y ordenar libros en tiempo real
  const filteredBooks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    return books
      .filter((b) => {
        if (selectedStatus !== 'all' && b.status !== selectedStatus) return false;
        if (selectedProvider !== 'all' && b.provider !== selectedProvider) return false;
        if (selectedFormat !== 'all' && b.format !== selectedFormat) return false;
        if (selectedTag && !(b.tags || []).includes(selectedTag)) return false;
        if (selectedCollection && !(b.collections || []).includes(selectedCollection)) return false;
        if (minRating > 0 && (b.rating || 0) < minRating) return false;
        if (onlyOfflineCached && !b.isCachedOffline) return false;

        if (q) {
          const matchesTitle = b.title.toLowerCase().includes(q);
          const matchesAuthor = (b.author || '').toLowerCase().includes(q);
          const matchesTag = (b.tags || []).some((t) => t.toLowerCase().includes(q));
          const matchesNotes = (b.notes || '').toLowerCase().includes(q);
          if (!matchesTitle && !matchesAuthor && !matchesTag && !matchesNotes) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === 'title') return a.title.localeCompare(b.title);
        if (sortBy === 'rating') return (b.rating || 0) - (a.rating || 0);
        if (sortBy === 'progressPercent') return (b.progressPercent || 0) - (a.progressPercent || 0);
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      });
  }, [
    books,
    selectedStatus,
    selectedProvider,
    selectedFormat,
    selectedTag,
    selectedCollection,
    minRating,
    onlyOfflineCached,
    searchQuery,
    sortBy,
  ]);

  // Calificar libro directamente desde la tarjeta en la estantería
  const handleQuickRateBook = async (bookId: string, rating: number) => {
    await syncEngine.updateBookReadingState(bookId, { rating }, true);
    await refreshLocalState();
  };

  // Descargar o liberar binario offline desde la tarjeta del libro
  const handleToggleOfflineCache = async (book: LocalBookRecord) => {
    if (book.isCachedOffline) {
      await binaryCache.removeBookBinary(book.fileHash);
      await refreshLocalState();
    } else {
      await coordinator.getOrDownloadBookForReading(book.id);
      await refreshLocalState();
    }
  };

  // Si hay un libro abierto en el visor (Módulo 4), renderizar el lector a pantalla completa
  if (activeReadingBookId) {
    return (
      <UnifiedBookReader
        bookId={activeReadingBookId}
        coordinator={coordinator}
        syncEngine={syncEngine}
        apiBaseUrl={apiBaseUrl}
        getAuthToken={getAuthToken}
        onClose={async () => {
          setActiveReadingBookId(null);
          await refreshLocalState();
        }}
        onConnectCloud={(provider) => {
          setActiveReadingBookId(null);
          handleRequestOpenFolderPicker(provider);
        }}
      />
    );
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        backgroundColor: '#F8FAFC',
        color: '#0F172A',
        display: 'flex',
        flexDirection: 'column',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      {/* ====================================================================
          BARRA SUPERIOR GLOBAL (Buscador, Estado de Sync, Vincular Nube, Auth)
      ==================================================================== */}
      <header
        style={{
          height: '68px',
          backgroundColor: '#FFFFFF',
          borderBottom: '1px solid #E2E8F0',
          padding: '0 24px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          position: 'sticky',
          top: 0,
          zIndex: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              backgroundColor: '#2563EB',
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 700,
              fontSize: '18px',
            }}
          >
            B
          </div>
          <div>
            <h1 style={{ fontSize: '17px', fontWeight: 700, margin: 0 }}>CloudReader</h1>
            <span style={{ fontSize: '12px', color: '#64748B' }}>
              PDF & ePub • OneDrive + Google Drive
            </span>
          </div>
        </div>

        {/* Buscador central */}
        <div style={{ flex: 1, maxWidth: '460px' }}>
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por título, autor, etiqueta o nota..."
            style={{
              width: '100%',
              padding: '10px 14px',
              borderRadius: '10px',
              border: '1px solid #CBD5E1',
              backgroundColor: '#F8FAFC',
              fontSize: '14px',
              outline: 'none',
            }}
          />
        </div>

        {/* Botones de Sincronización, Vincular Carpeta OneDrive/GDrive y Cuenta */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span
            style={{
              padding: '6px 10px',
              borderRadius: '999px',
              fontSize: '12px',
              fontWeight: 500,
              backgroundColor:
                syncStatus === 'syncing'
                  ? '#DBEAFE'
                  : syncStatus === 'offline'
                  ? '#FEF3C7'
                  : syncStatus === 'error'
                  ? '#FEE2E2'
                  : '#DCFCE7',
              color:
                syncStatus === 'syncing'
                  ? '#1D4ED8'
                  : syncStatus === 'offline'
                  ? '#B45309'
                  : syncStatus === 'error'
                  ? '#B91C1C'
                  : '#15803D',
            }}
          >
            {syncStatus === 'syncing'
              ? 'Sincronizando...'
              : syncStatus === 'offline'
              ? 'Modo Offline'
              : syncStatus === 'error'
              ? 'Pendiente de Sync'
              : 'Sincronizado'}
          </span>

          <button
            onClick={() => handleRequestOpenFolderPicker()}
            style={{
              padding: '10px 14px',
              borderRadius: '10px',
              backgroundColor: '#2563EB',
              color: '#FFFFFF',
              border: 'none',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 600,
            }}
          >
            + Vincular Carpeta (OneDrive / GDrive)
          </button>

          <button
            onClick={() => setIsAuthModalOpen(true)}
            style={{
              padding: '10px 14px',
              borderRadius: '10px',
              backgroundColor: '#F1F5F9',
              color: '#0F172A',
              border: '1px solid #CBD5E1',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 500,
            }}
          >
            {backendToken ? userEmail || 'Cuenta activa' : 'Iniciar sesión'}
          </button>
        </div>
      </header>

      {/* ====================================================================
          BANNER DE CONFLICTO DE LECTURA ENTRE DISPOSITIVOS (Si existe)
      ==================================================================== */}
      {activeConflict && (
        <div
          style={{
            backgroundColor: '#FFFBEB',
            borderBottom: '1px solid #F59E0B',
            padding: '12px 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '13px',
            color: '#92400E',
          }}
        >
          <span>
            Conflicto de progreso en <strong>{activeConflict.localState.title}</strong>: este
            dispositivo está en {activeConflict.localState.progressPercent}%, pero el servidor
            registró {activeConflict.serverState.progressPercent}% desde otro dispositivo.
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={async () => {
                await syncEngine.resolveReadingConflict(
                  activeConflict.bookId,
                  'use_server',
                  activeConflict.serverState
                );
                setActiveConflict(null);
                await refreshLocalState();
              }}
              style={{
                padding: '6px 12px',
                borderRadius: '6px',
                backgroundColor: '#D97706',
                color: '#FFFFFF',
                border: 'none',
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              Usar posición más reciente del servidor
            </button>
            <button
              onClick={async () => {
                await syncEngine.resolveReadingConflict(activeConflict.bookId, 'keep_local');
                setActiveConflict(null);
                await refreshLocalState();
              }}
              style={{
                padding: '6px 12px',
                borderRadius: '6px',
                backgroundColor: 'transparent',
                color: '#92400E',
                border: '1px solid #D97706',
                cursor: 'pointer',
              }}
            >
              Conservar progreso de este dispositivo
            </button>
          </div>
        </div>
      )}

      {/* ====================================================================
          CUERPO PRINCIPAL: BARRA LATERAL DE CLASIFICACIÓN + ESTANTERÍA
      ==================================================================== */}
      <div style={{ flex: 1, display: 'flex', maxWidth: '1440px', width: '100%', margin: '0 auto' }}>
        {/* BARRA LATERAL IZQUIERDA (Filtros, Etiquetas, Colecciones y Memoria Offline) */}
        <aside
          style={{
            width: '270px',
            flexShrink: 0,
            borderRight: '1px solid #E2E8F0',
            backgroundColor: '#FFFFFF',
            padding: '20px 16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '22px',
          }}
        >
          {/* 1. Estado de lectura */}
          <div>
            <h3
              style={{
                fontSize: '12px',
                fontWeight: 700,
                textTransform: 'uppercase',
                color: '#64748B',
                margin: '0 0 10px 0',
                letterSpacing: '0.04em',
              }}
            >
              Estado de lectura
            </h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {(
                [
                  { id: 'all', label: 'Todos los libros' },
                  { id: 'reading', label: 'Leyendo actualmente' },
                  { id: 'unread', label: 'Por leer' },
                  { id: 'completed', label: 'Terminados' },
                  { id: 'dropped', label: 'Pausados' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  onClick={() => setSelectedStatus(item.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: 'none',
                    backgroundColor: selectedStatus === item.id ? '#EFF6FF' : 'transparent',
                    color: selectedStatus === item.id ? '#1D4ED8' : '#334155',
                    fontWeight: selectedStatus === item.id ? 600 : 400,
                    cursor: 'pointer',
                    fontSize: '13px',
                  }}
                >
                  <span>{item.label}</span>
                  <span
                    style={{
                      fontSize: '12px',
                      backgroundColor: selectedStatus === item.id ? '#DBEAFE' : '#F1F5F9',
                      padding: '2px 8px',
                      borderRadius: '999px',
                    }}
                  >
                    {statusCounts[item.id] || 0}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* 2. Filtro por Nube y Formato */}
          <div>
            <h3
              style={{
                fontSize: '12px',
                fontWeight: 700,
                textTransform: 'uppercase',
                color: '#64748B',
                margin: '0 0 10px 0',
                letterSpacing: '0.04em',
              }}
            >
              Nube y Formato
            </h3>
            <div style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
              {(
                [
                  { id: 'all', label: 'Todas' },
                  { id: 'onedrive', label: 'OneDrive' },
                  { id: 'gdrive', label: 'GDrive' },
                ] as const
              ).map((prov) => (
                <button
                  key={prov.id}
                  onClick={() => setSelectedProvider(prov.id)}
                  style={{
                    flex: 1,
                    padding: '6px 8px',
                    borderRadius: '6px',
                    border: '1px solid #CBD5E1',
                    backgroundColor: selectedProvider === prov.id ? '#0F172A' : '#FFFFFF',
                    color: selectedProvider === prov.id ? '#FFFFFF' : '#334155',
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  {prov.label}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', gap: '6px', marginBottom: '10px' }}>
              {(
                [
                  { id: 'all', label: 'PDF + ePub' },
                  { id: 'pdf', label: 'Solo PDF' },
                  { id: 'epub', label: 'Solo ePub' },
                ] as const
              ).map((fmt) => (
                <button
                  key={fmt.id}
                  onClick={() => setSelectedFormat(fmt.id)}
                  style={{
                    flex: 1,
                    padding: '6px 8px',
                    borderRadius: '6px',
                    border: '1px solid #CBD5E1',
                    backgroundColor: selectedFormat === fmt.id ? '#0F172A' : '#FFFFFF',
                    color: selectedFormat === fmt.id ? '#FFFFFF' : '#334155',
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  {fmt.label}
                </button>
              ))}
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '13px',
                color: '#334155',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={onlyOfflineCached}
                onChange={(e) => setOnlyOfflineCached(e.target.checked)}
              />
              Solo descargados Offline ({cacheStats.cachedBooksCount})
            </label>
          </div>

          {/* 3. Filtro por Calificación mínima */}
          <div>
            <h3
              style={{
                fontSize: '12px',
                fontWeight: 700,
                textTransform: 'uppercase',
                color: '#64748B',
                margin: '0 0 8px 0',
                letterSpacing: '0.04em',
              }}
            >
              Calificación mínima
            </h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  onClick={() => setMinRating(minRating === star ? 0 : star)}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '18px',
                    color: minRating >= star ? '#F59E0B' : '#CBD5E1',
                  }}
                >
                  ★
                </button>
              ))}
              {minRating > 0 && (
                <button
                  onClick={() => setMinRating(0)}
                  style={{
                    marginLeft: 'auto',
                    fontSize: '12px',
                    color: '#2563EB',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                  }}
                >
                  Limpiar
                </button>
              )}
            </div>
          </div>

          {/* 4. Etiquetas (Tags) */}
          <div>
            <h3
              style={{
                fontSize: '12px',
                fontWeight: 700,
                textTransform: 'uppercase',
                color: '#64748B',
                margin: '0 0 8px 0',
                letterSpacing: '0.04em',
              }}
            >
              Etiquetas ({allTags.length})
            </h3>
            {allTags.length === 0 ? (
              <p style={{ fontSize: '12px', color: '#94A3B8', margin: 0 }}>
                Agrega etiquetas a tus libros para clasificarlos.
              </p>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {allTags.map(([tag, count]) => (
                  <button
                    key={tag}
                    onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '999px',
                      border: '1px solid #CBD5E1',
                      backgroundColor: selectedTag === tag ? '#2563EB' : '#F8FAFC',
                      color: selectedTag === tag ? '#FFFFFF' : '#334155',
                      fontSize: '12px',
                      cursor: 'pointer',
                    }}
                  >
                    #{tag} ({count})
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 5. Colecciones */}
          {allCollections.length > 0 && (
            <div>
              <h3
                style={{
                  fontSize: '12px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  color: '#64748B',
                  margin: '0 0 8px 0',
                  letterSpacing: '0.04em',
                }}
              >
                Colecciones
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                {allCollections.map(([col, count]) => (
                  <button
                    key={col}
                    onClick={() => setSelectedCollection(selectedCollection === col ? null : col)}
                    style={{
                      textAlign: 'left',
                      padding: '6px 10px',
                      borderRadius: '6px',
                      border: 'none',
                      backgroundColor: selectedCollection === col ? '#EFF6FF' : 'transparent',
                      color: selectedCollection === col ? '#1D4ED8' : '#334155',
                      fontSize: '13px',
                      cursor: 'pointer',
                    }}
                  >
                    📁 {col} ({count})
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 6. Estado de almacenamiento Offline */}
          <div
            style={{
              marginTop: 'auto',
              padding: '12px',
              borderRadius: '10px',
              backgroundColor: '#F1F5F9',
              fontSize: '12px',
              color: '#475569',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: '4px', color: '#0F172A' }}>
              Caché Offline Local
            </div>
            <div>
              {cacheStats.cachedBooksCount} libros descargados ({cacheStats.totalMB} MB)
            </div>
            <button
              onClick={async () => {
                await binaryCache.enforceMaxCacheSizeMB(0);
                await refreshLocalState();
              }}
              style={{
                marginTop: '8px',
                background: 'none',
                border: 'none',
                color: '#2563EB',
                padding: 0,
                fontSize: '12px',
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              Liberar espacio local
            </button>
          </div>
        </aside>

        {/* ÁREA PRINCIPAL DE LA ESTANTERÍA DE LIBROS */}
        <main style={{ flex: 1, padding: '24px', overflowY: 'auto' }}>
          {/* Barra de ordenamiento y resumen de filtros activos */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: '20px',
              flexWrap: 'wrap',
              gap: '12px',
            }}
          >
            <div>
              <h2 style={{ fontSize: '20px', fontWeight: 700, margin: 0 }}>
                Mi Biblioteca ({filteredBooks.length})
              </h2>
              {(selectedTag || selectedCollection || minRating > 0) && (
                <div style={{ fontSize: '13px', color: '#64748B', marginTop: '4px' }}>
                  Filtros activos:{' '}
                  {selectedTag && <strong style={{ marginRight: '8px' }}>#{selectedTag}</strong>}
                  {selectedCollection && (
                    <strong style={{ marginRight: '8px' }}>📁 {selectedCollection}</strong>
                  )}
                  {minRating > 0 && <strong>≥ {minRating}★</strong>}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '13px', color: '#64748B' }}>Ordenar por:</span>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as any)}
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid #CBD5E1',
                  backgroundColor: '#FFFFFF',
                  fontSize: '13px',
                }}
              >
                <option value="updatedAt">Lectura más reciente</option>
                <option value="progressPercent">Mayor progreso (%)</option>
                <option value="rating">Mejor calificación (★)</option>
                <option value="title">Título (A-Z)</option>
              </select>
            </div>
          </div>

          {/* Estado vacío si aún no se han vinculado carpetas de OneDrive / Google Drive */}
          {filteredBooks.length === 0 ? (
            <div
              style={{
                backgroundColor: '#FFFFFF',
                border: '1px dashed #CBD5E1',
                borderRadius: '16px',
                padding: '48px 24px',
                textAlign: 'center',
                maxWidth: '520px',
                margin: '40px auto',
              }}
            >
              <h3 style={{ fontSize: '18px', fontWeight: 600, marginBottom: '8px' }}>
                {books.length === 0
                  ? 'Conecta tu carpeta de libros en OneDrive o Google Drive'
                  : 'Ningún libro coincide con los filtros actuales'}
              </h3>
              <p style={{ fontSize: '14px', color: '#64748B', marginBottom: '20px' }}>
                {books.length === 0
                  ? 'Tus archivos PDF y ePub se mantienen en tu propia nube y se descargan bajo demanda para lectura offline en Web y Móvil.'
                  : 'Prueba limpiando los filtros de etiquetas o estado en la barra lateral.'}
              </p>
              <button
                onClick={() => handleRequestOpenFolderPicker()}
                style={{
                  padding: '12px 20px',
                  borderRadius: '10px',
                  backgroundColor: '#2563EB',
                  color: '#FFFFFF',
                  border: 'none',
                  cursor: 'pointer',
                  fontWeight: 600,
                  fontSize: '14px',
                }}
              >
                + Vincular carpeta de OneDrive o Google Drive
              </button>
            </div>
          ) : (
            /* CUADRÍCULA DE TARJETAS DE LIBROS */
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(265px, 1fr))',
                gap: '20px',
              }}
            >
              {filteredBooks.map((book) => {
                const statusInfo = STATUS_LABELS[book.status];
                return (
                  <div
                    key={book.id}
                    style={{
                      backgroundColor: '#FFFFFF',
                      border: '1px solid #E2E8F0',
                      borderRadius: '14px',
                      padding: '16px',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      gap: '12px',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
                    }}
                  >
                    <div>
                      {/* Fila superior: Formato, Nube y Estado */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '6px',
                          marginBottom: '10px',
                        }}
                      >
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '6px',
                              fontSize: '11px',
                              fontWeight: 700,
                              backgroundColor: book.format === 'pdf' ? '#FEE2E2' : '#E0E7FF',
                              color: book.format === 'pdf' ? '#B91C1C' : '#3730A3',
                              textTransform: 'uppercase',
                            }}
                          >
                            {book.format}
                          </span>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '6px',
                              fontSize: '11px',
                              backgroundColor: '#F1F5F9',
                              color: '#475569',
                            }}
                          >
                            {book.provider === 'onedrive' ? 'OneDrive' : 'Google Drive'}
                          </span>
                        </div>

                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 600,
                            backgroundColor: statusInfo.badgeBg,
                            color: statusInfo.badgeText,
                          }}
                        >
                          {statusInfo.label}
                        </span>
                      </div>

                      {/* Título y autor */}
                      <h3
                        onClick={() => setActiveReadingBookId(book.id)}
                        style={{
                          fontSize: '16px',
                          fontWeight: 600,
                          margin: '0 0 4px 0',
                          cursor: 'pointer',
                          color: '#0F172A',
                          lineHeight: 1.35,
                        }}
                      >
                        {book.title}
                      </h3>
                      <p style={{ fontSize: '13px', color: '#64748B', margin: '0 0 12px 0' }}>
                        {book.author || 'Autor desconocido'}
                      </p>

                      {/* Barra de progreso de lectura */}
                      <div style={{ marginBottom: '10px' }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: '12px',
                            color: '#64748B',
                            marginBottom: '4px',
                          }}
                        >
                          <span>Progreso</span>
                          <span style={{ fontWeight: 600, color: '#0F172A' }}>
                            {book.progressPercent}%
                          </span>
                        </div>
                        <div
                          style={{
                            height: '6px',
                            width: '100%',
                            backgroundColor: '#E2E8F0',
                            borderRadius: '999px',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              height: '100%',
                              width: `${book.progressPercent}%`,
                              backgroundColor: '#2563EB',
                            }}
                          />
                        </div>
                      </div>

                      {/* Calificación interactiva de 1 a 5 estrellas */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          marginBottom: '10px',
                        }}
                      >
                        <div style={{ display: 'flex', gap: '2px' }}>
                          {[1, 2, 3, 4, 5].map((star) => (
                            <button
                              key={star}
                              onClick={() => handleQuickRateBook(book.id, star)}
                              style={{
                                background: 'none',
                                border: 'none',
                                cursor: 'pointer',
                                fontSize: '16px',
                                color: (book.rating || 0) >= star ? '#F59E0B' : '#CBD5E1',
                                padding: '0 2px',
                              }}
                              title={`Calificar con ${star} estrellas`}
                            >
                              ★
                            </button>
                          ))}
                        </div>

                        <button
                          onClick={() => handleToggleOfflineCache(book)}
                          style={{
                            fontSize: '11px',
                            padding: '3px 8px',
                            borderRadius: '6px',
                            border: '1px solid #CBD5E1',
                            backgroundColor: book.isCachedOffline ? '#DCFCE7' : '#FFFFFF',
                            color: book.isCachedOffline ? '#15803D' : '#475569',
                            cursor: 'pointer',
                          }}
                        >
                          {book.isCachedOffline ? '✓ Offline' : '↓ Guardar Offline'}
                        </button>
                      </div>

                      {/* Etiquetas del libro */}
                      {book.tags && book.tags.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                          {book.tags.map((tag) => (
                            <span
                              key={tag}
                              onClick={() => setSelectedTag(tag)}
                              style={{
                                fontSize: '11px',
                                padding: '2px 8px',
                                borderRadius: '999px',
                                backgroundColor: '#F1F5F9',
                                color: '#334155',
                                cursor: 'pointer',
                              }}
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Botones de acción: Abrir Lector y Clasificar/Editar Etiquetas */}
                    <div
                      style={{
                        display: 'flex',
                        gap: '8px',
                        paddingTop: '10px',
                        borderTop: '1px solid #F1F5F9',
                      }}
                    >
                      <button
                        onClick={() => setActiveReadingBookId(book.id)}
                        style={{
                          flex: 1,
                          padding: '9px 12px',
                          borderRadius: '8px',
                          backgroundColor: '#2563EB',
                          color: '#FFFFFF',
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: '13px',
                          fontWeight: 600,
                        }}
                      >
                        {book.progressPercent > 0 ? 'Continuar lectura' : 'Abrir libro'}
                      </button>
                      <button
                        onClick={() => setEditingBook(book)}
                        style={{
                          padding: '9px 12px',
                          borderRadius: '8px',
                          backgroundColor: '#F8FAFC',
                          color: '#334155',
                          border: '1px solid #CBD5E1',
                          cursor: 'pointer',
                          fontSize: '13px',
                        }}
                        title="Editar etiquetas, colección, estado o notas"
                      >
                        Clasificar
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </main>
      </div>

      {/* ====================================================================
          MODAL 1: EDITOR DE CLASIFICACIÓN (Etiquetas, Colecciones, Estado, Notas)
      ==================================================================== */}
      {editingBook && (
        <BookMetadataEditorModal
          book={editingBook}
          onClose={() => setEditingBook(null)}
          onSave={async (patch) => {
            await syncEngine.updateBookReadingState(editingBook.id, patch, true);
            setEditingBook(null);
            await refreshLocalState();
          }}
        />
      )}

      {/* ====================================================================
          MODAL 2: EXPLORADOR Y VINCULADOR DE CARPETAS (OneDrive / Google Drive)
      ==================================================================== */}
      {isFolderPickerOpen && (
        <CloudFolderPickerModal
          coordinator={coordinator}
          initialProvider={folderPickerInitialProvider}
          onClose={() => setIsFolderPickerOpen(false)}
          onFolderSynced={async () => {
            setIsFolderPickerOpen(false);
            await refreshLocalState();
          }}
        />
      )}

      {/* ====================================================================
          MODAL 3: LOGIN / REGISTRO EN TU SERVIDOR BACKEND (`server.ts`)
      ==================================================================== */}
      {isAuthModalOpen && (
        <BackendAuthModal
          apiBaseUrl={apiBaseUrl}
          currentEmail={userEmail}
          isLoggedIn={Boolean(backendToken)}
          onClose={() => {
            setIsAuthModalOpen(false);
            setPendingOpenFolderPicker(false);
          }}
          onAuthSuccess={(token, email) => {
            localStorage.setItem('cloud_reader_backend_jwt', token);
            localStorage.setItem('cloud_reader_user_email', email);
            tokenRef.current = token;
            setBackendToken(token);
            setUserEmail(email);
            setIsAuthModalOpen(false);
            if (pendingOpenFolderPicker) {
              setPendingOpenFolderPicker(false);
              setIsFolderPickerOpen(true);
            }
          }}
          onLogout={() => {
            localStorage.removeItem('cloud_reader_backend_jwt');
            localStorage.removeItem('cloud_reader_user_email');
            oauthManager.clearAllLocalTokens();
            tokenRef.current = null;
            setBackendToken(null);
            setUserEmail('');
            setIsAuthModalOpen(false);
          }}
        />
      )}
    </div>
  );
};

// ============================================================================
// 3. SUB-COMPONENTE: BookMetadataEditorModal (Clasificar, Tags, Rating, Notas)
// ============================================================================

interface BookMetadataEditorModalProps {
  book: LocalBookRecord;
  onClose: () => void;
  onSave: (patch: {
    status: ReadingStatus;
    rating: number | null;
    tags: string[];
    collections: string[];
    notes: string | null;
  }) => Promise<void>;
}

const BookMetadataEditorModal: React.FC<BookMetadataEditorModalProps> = ({
  book,
  onClose,
  onSave,
}) => {
  const [status, setStatus] = useState<ReadingStatus>(book.status);
  const [rating, setRating] = useState<number | null>(book.rating ?? null);
  const [tagsInput, setTagsInput] = useState<string>((book.tags || []).join(', '));
  const [collectionsInput, setCollectionsInput] = useState<string>(
    (book.collections || []).join(', ')
  );
  const [notes, setNotes] = useState<string>(book.notes || '');
  const [isSaving, setIsSaving] = useState<boolean>(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    const cleanTags = tagsInput
      .split(',')
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean);
    const cleanCollections = collectionsInput
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);

    await onSave({
      status,
      rating,
      tags: Array.from(new Set(cleanTags)),
      collections: Array.from(new Set(cleanCollections)),
      notes: notes.trim() || null,
    });
    setIsSaving(false);
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 60,
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          backgroundColor: '#FFFFFF',
          borderRadius: '16px',
          maxWidth: '480px',
          width: '100%',
          padding: '24px',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
        }}
      >
        <h3 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
          Clasificar: {book.title}
        </h3>

        <div>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            Estado de lectura
          </label>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as ReadingStatus)}
            style={{
              width: '100%',
              padding: '10px',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
              fontSize: '14px',
            }}
          >
            <option value="unread">Por leer</option>
            <option value="reading">Leyendo</option>
            <option value="completed">Terminado</option>
            <option value="dropped">Pausado</option>
          </select>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            Calificación (1 a 5 estrellas)
          </label>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                type="button"
                key={star}
                onClick={() => setRating(star)}
                style={{
                  fontSize: '22px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: (rating || 0) >= star ? '#F59E0B' : '#CBD5E1',
                }}
              >
                ★
              </button>
            ))}
            {rating && (
              <button
                type="button"
                onClick={() => setRating(null)}
                style={{
                  fontSize: '12px',
                  color: '#64748B',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                Sin calificar
              </button>
            )}
          </div>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            Etiquetas (separadas por coma)
          </label>
          <input
            type="text"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
            placeholder="ciencia-ficcion, favoritos, arquitectura, universidad"
            style={{
              width: '100%',
              padding: '10px',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
              fontSize: '14px',
            }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            Colecciones / Carpetas temáticas (separadas por coma)
          </label>
          <input
            type="text"
            value={collectionsInput}
            onChange={(e) => setCollectionsInput(e.target.value)}
            placeholder="Lecturas 2026, Investigación, Novelas"
            style={{
              width: '100%',
              padding: '10px',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
              fontSize: '14px',
            }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            Reseña o notas personales
          </label>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={3}
            placeholder="Ideas principales del libro..."
            style={{
              width: '100%',
              padding: '10px',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
              fontSize: '14px',
              resize: 'vertical',
            }}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '8px' }}>
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: '10px 16px',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
              backgroundColor: '#FFFFFF',
              cursor: 'pointer',
            }}
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={isSaving}
            style={{
              padding: '10px 18px',
              borderRadius: '8px',
              border: 'none',
              backgroundColor: '#2563EB',
              color: '#FFFFFF',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {isSaving ? 'Guardando...' : 'Guardar cambios'}
          </button>
        </div>
      </form>
    </div>
  );
};

// ============================================================================
// 4. SUB-COMPONENTE: CloudFolderPickerModal (OneDrive & Google Drive Explorer)
// ============================================================================

interface CloudFolderPickerModalProps {
  coordinator: CloudLibraryCoordinator;
  initialProvider?: CloudProvider;
  onClose: () => void;
  onFolderSynced: () => Promise<void>;
}

const CloudFolderPickerModal: React.FC<CloudFolderPickerModalProps> = ({
  coordinator,
  initialProvider = 'gdrive',
  onClose,
  onFolderSynced,
}) => {
  const [provider, setProvider] = useState<CloudProvider>(initialProvider);
  const [currentParentId, setCurrentParentId] = useState<string>('root');
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string; name: string }>>([
    { id: 'root', name: 'Raíz' },
  ]);
  const [folders, setFolders] = useState<CloudFolderEntry[]>([]);
  const [isLoadingFolders, setIsLoadingFolders] = useState<boolean>(false);
  const [isScanningBooks, setIsScanningBooks] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [tokenRevision, setTokenRevision] = useState<number>(0);

  const storedToken = useMemo(() => oauthManager.getStoredTokens(provider), [provider, tokenRevision]);

  const loadSubfolders = useCallback(
    async (targetParentId: string) => {
      setIsLoadingFolders(true);
      setErrorMsg(null);
      try {
        const adapter = coordinator.getAdapter(provider);
        const list = await adapter.listSubfolders(targetParentId);
        setFolders(list);
      } catch (err: any) {
        setErrorMsg(err?.message || 'No se pudieron listar las carpetas.');
      } finally {
        setIsLoadingFolders(false);
      }
    },
    [coordinator, provider]
  );

  useEffect(() => {
    let active = true;
    setCurrentParentId('root');
    setBreadcrumbs([{ id: 'root', name: 'Raíz' }]);
    setErrorMsg(null);

    async function checkAndLoad() {
      let tok = oauthManager.getStoredTokens(provider);
      if (!tok) {
        tok = await oauthManager.fetchTokenFromBackend(provider);
        if (active && tok) {
          setTokenRevision((r) => r + 1);
        }
      }
      if (!active) return;
      if (tok) {
        loadSubfolders('root');
      } else {
        setFolders([]);
      }
    }

    checkAndLoad();
    return () => {
      active = false;
    };
  }, [provider, loadSubfolders]);

  const handleDisconnectProvider = () => {
    oauthManager.disconnectProvider(provider, true);
    setFolders([]);
    setErrorMsg(null);
    setTokenRevision((r) => r + 1);
  };

  const handleConnectOAuth = async () => {
    try {
      const authUrl = await oauthManager.startLoginFlow(provider);
      window.location.href = authUrl;
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error al iniciar flujo OAuth 2.0.');
    }
  };

  const handleSelectAndSyncFolder = async (folderId: string, folderName: string, path?: string) => {
    setIsScanningBooks(true);
    setErrorMsg(null);
    try {
      await coordinator.linkAndScanCloudFolder({
        provider,
        remoteFolderId: folderId,
        folderName,
        folderPath: path,
        recursive: true,
      });
      await onFolderSynced();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error al escanear libros en la carpeta seleccionada.');
    } finally {
      setIsScanningBooks(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 60,
      }}
    >
      <div
        style={{
          backgroundColor: '#FFFFFF',
          borderRadius: '16px',
          maxWidth: '560px',
          width: '100%',
          padding: '24px',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
          maxHeight: '85vh',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
            Vincular Carpeta de Nube
          </h3>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', fontSize: '18px', cursor: 'pointer' }}
          >
            ✕
          </button>
        </div>

        {/* Selector de proveedor: Microsoft OneDrive o Google Drive */}
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            onClick={() => setProvider('onedrive')}
            style={{
              flex: 1,
              padding: '10px',
              borderRadius: '10px',
              border: provider === 'onedrive' ? '2px solid #2563EB' : '1px solid #CBD5E1',
              backgroundColor: provider === 'onedrive' ? '#EFF6FF' : '#FFFFFF',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Microsoft OneDrive
          </button>
          <button
            onClick={() => setProvider('gdrive')}
            style={{
              flex: 1,
              padding: '10px',
              borderRadius: '10px',
              border: provider === 'gdrive' ? '2px solid #2563EB' : '1px solid #CBD5E1',
              backgroundColor: provider === 'gdrive' ? '#EFF6FF' : '#FFFFFF',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Google Drive
          </button>
        </div>

        {errorMsg && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '8px',
              backgroundColor: '#FEE2E2',
              color: '#B91C1C',
              fontSize: '13px',
            }}
          >
            {errorMsg}
          </div>
        )}

        {!storedToken ? (
          <div style={{ textAlign: 'center', padding: '24px 12px' }}>
            <p style={{ fontSize: '14px', color: '#475569', marginBottom: '16px' }}>
              Conecta tu cuenta de {provider === 'onedrive' ? 'Microsoft OneDrive' : 'Google Drive'}{' '}
              con permisos de solo lectura para elegir la carpeta donde guardas tus PDFs y ePubs.
            </p>
            <button
              onClick={handleConnectOAuth}
              style={{
                padding: '12px 20px',
                borderRadius: '10px',
                backgroundColor: '#2563EB',
                color: '#FFFFFF',
                border: 'none',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Conectar cuenta de {provider === 'onedrive' ? 'OneDrive' : 'Google Drive'} (OAuth 2.0)
            </button>
          </div>
        ) : (
          <>
            {/* Cuenta conectada + botón Desconectar */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '12px',
                color: '#475569',
                backgroundColor: '#F1F5F9',
                padding: '6px 10px',
                borderRadius: '8px',
              }}
            >
              <span>
                Conectado:{' '}
                <strong>{storedToken.accountEmail || storedToken.accountName || 'Cuenta vinculada'}</strong>
              </span>
              <button
                onClick={handleDisconnectProvider}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#DC2626',
                  cursor: 'pointer',
                  fontSize: '12px',
                  fontWeight: 600,
                }}
              >
                Desconectar
              </button>
            </div>

            {/* Migas de pan (Breadcrumbs) para navegar subcarpetas */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                backgroundColor: '#F8FAFC',
                padding: '8px 12px',
                borderRadius: '8px',
                fontSize: '13px',
              }}
            >
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {breadcrumbs.map((bc, idx) => (
                  <span key={bc.id}>
                    <button
                      onClick={() => {
                        setCurrentParentId(bc.id);
                        setBreadcrumbs(breadcrumbs.slice(0, idx + 1));
                        loadSubfolders(bc.id);
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: '#2563EB',
                        cursor: 'pointer',
                        padding: 0,
                        fontWeight: idx === breadcrumbs.length - 1 ? 700 : 400,
                      }}
                    >
                      {bc.name}
                    </button>
                    {idx < breadcrumbs.length - 1 && ' / '}
                  </span>
                ))}
              </div>

              <button
                onClick={() =>
                  handleSelectAndSyncFolder(
                    currentParentId,
                    breadcrumbs[breadcrumbs.length - 1].name
                  )
                }
                disabled={isScanningBooks}
                style={{
                  padding: '6px 12px',
                  borderRadius: '6px',
                  backgroundColor: '#15803D',
                  color: '#FFFFFF',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: '12px',
                  fontWeight: 600,
                }}
              >
                {isScanningBooks ? 'Indexando...' : 'Vincular carpeta actual'}
              </button>
            </div>

            {/* Lista de subcarpetas */}
            <div
              style={{
                flex: 1,
                overflowY: 'auto',
                border: '1px solid #E2E8F0',
                borderRadius: '10px',
                minHeight: '220px',
                maxHeight: '320px',
              }}
            >
              {isLoadingFolders ? (
                <p style={{ padding: '24px', textAlign: 'center', color: '#64748B', fontSize: '13px' }}>
                  Cargando carpetas de {provider === 'onedrive' ? 'OneDrive' : 'Google Drive'}...
                </p>
              ) : folders.length === 0 ? (
                <p style={{ padding: '24px', textAlign: 'center', color: '#64748B', fontSize: '13px' }}>
                  No hay subcarpetas aquí. Puedes vincular esta carpeta directamente con el botón verde.
                </p>
              ) : (
                folders.map((folder) => (
                  <div
                    key={folder.remoteFolderId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 14px',
                      borderBottom: '1px solid #F1F5F9',
                    }}
                  >
                    <button
                      onClick={() => {
                        setCurrentParentId(folder.remoteFolderId);
                        setBreadcrumbs((prev) => [
                          ...prev,
                          { id: folder.remoteFolderId, name: folder.name },
                        ]);
                        loadSubfolders(folder.remoteFolderId);
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        textAlign: 'left',
                        cursor: 'pointer',
                        fontSize: '14px',
                        color: '#0F172A',
                        fontWeight: 500,
                        flex: 1,
                      }}
                    >
                      📁 {folder.name}
                    </button>

                    <button
                      onClick={() =>
                        handleSelectAndSyncFolder(
                          folder.remoteFolderId,
                          folder.name,
                          folder.pathDisplay
                        )
                      }
                      disabled={isScanningBooks}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '6px',
                        backgroundColor: '#EFF6FF',
                        color: '#1D4ED8',
                        border: '1px solid #BFDBFE',
                        cursor: 'pointer',
                        fontSize: '12px',
                        fontWeight: 600,
                      }}
                    >
                      Vincular
                    </button>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 5. SUB-COMPONENTE: BackendAuthModal (Login / Registro contra `server.ts`)
// ============================================================================

interface BackendAuthModalProps {
  apiBaseUrl: string;
  currentEmail: string;
  isLoggedIn: boolean;
  onClose: () => void;
  onAuthSuccess: (jwtToken: string, email: string) => void;
  onLogout: () => void;
}

const BackendAuthModal: React.FC<BackendAuthModalProps> = ({
  apiBaseUrl,
  currentEmail,
  isLoggedIn,
  onClose,
  onAuthSuccess,
  onLogout,
}) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState<string>(currentEmail);
  const [password, setPassword] = useState<string>('');
  const [displayName, setDisplayName] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const res = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          ...(mode === 'register' ? { displayName } : {}),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || 'Error de autenticación');
      }

      onAuthSuccess(data.token, data.user.email);
    } catch (err: any) {
      setError(err?.message || 'No se pudo conectar con el servidor backend.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 60,
      }}
    >
      <div
        style={{
          backgroundColor: '#FFFFFF',
          borderRadius: '16px',
          maxWidth: '400px',
          width: '100%',
          padding: '24px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '16px' }}>
          <h3 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
            Cuenta de Sincronización
          </h3>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', fontSize: '18px', cursor: 'pointer' }}
          >
            ✕
          </button>
        </div>

        {isLoggedIn ? (
          <div>
            <p style={{ fontSize: '14px', color: '#334155', marginBottom: '16px' }}>
              Sesión iniciada como <strong>{currentEmail}</strong>. Tu progreso de lectura,
              etiquetas y calificaciones se sincronizan automáticamente entre tus dispositivos.
            </p>
            <button
              onClick={onLogout}
              style={{
                width: '100%',
                padding: '10px',
                borderRadius: '8px',
                backgroundColor: '#FEE2E2',
                color: '#B91C1C',
                border: 'none',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Cerrar sesión
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {error && (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: '6px',
                  backgroundColor: '#FEE2E2',
                  color: '#B91C1C',
                  fontSize: '12px',
                }}
              >
                {error}
              </div>
            )}

            {mode === 'register' && (
              <input
                type="text"
                placeholder="Tu nombre"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                style={{
                  padding: '10px',
                  borderRadius: '8px',
                  border: '1px solid #CBD5E1',
                  fontSize: '14px',
                }}
              />
            )}

            <input
              type="email"
              required
              placeholder="Correo electrónico"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              style={{
                padding: '10px',
                borderRadius: '8px',
                border: '1px solid #CBD5E1',
                fontSize: '14px',
              }}
            />

            <input
              type="password"
              required
              minLength={8}
              placeholder="Contraseña (mín. 8 caracteres)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{
                padding: '10px',
                borderRadius: '8px',
                border: '1px solid #CBD5E1',
                fontSize: '14px',
              }}
            />

            <button
              type="submit"
              disabled={loading}
              style={{
                padding: '10px',
                borderRadius: '8px',
                backgroundColor: '#2563EB',
                color: '#FFFFFF',
                border: 'none',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {loading
                ? 'Conectando...'
                : mode === 'login'
                ? 'Iniciar sesión'
                : 'Crear cuenta'}
            </button>

            <button
              type="button"
              onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
              style={{
                background: 'none',
                border: 'none',
                color: '#2563EB',
                fontSize: '13px',
                cursor: 'pointer',
              }}
            >
              {mode === 'login'
                ? '¿No tienes cuenta? Regístrate aquí'
                : '¿Ya tienes cuenta? Inicia sesión'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default CloudReaderLibraryDashboard;
