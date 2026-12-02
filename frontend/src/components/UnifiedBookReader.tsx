/**
 * ============================================================================
 * MÓDULO 4: VISORES UNIFICADOS DE LECTURA PDF (PDF.js) Y ePUB (Epub.js)
 * CON TEMAS (Claro, Sepia, Oscuro), RESTAURACIÓN DE PÁGINA / EPUB CFI,
 * MARCADORES, CALIFICACIÓN RÁPIDA Y GUARDADO AUTOMÁTICO OFFLINE-FIRST
 * ============================================================================
 *
 * INSTALACIÓN EN EL FRONTEND (Next.js + Capacitor):
 *   npm install pdfjs-dist epubjs lucide-react
 *
 * ARQUITECTURA DE ESTE MÓDULO:
 *   1. `UnifiedBookReader`: Componente contenedor principal que recibe `bookId`,
 *      solicita el binario a `CloudLibraryCoordinator.getOrDownloadBookForReading()`
 *      (mostrando barra de progreso si se descarga de OneDrive/GDrive o abriendo
 *      instantáneamente desde IndexedDB / Capacitor Filesystem si ya está en caché).
 *   2. Barra superior y panel de controles de lectura:
 *      - Selector de tema visual (`light` | `sepia` | `dark`) aplicado tanto al
 *        DOM de Epub.js como al filtro de `<canvas>` de PDF.js.
 *      - Control de escala/zoom (PDF) y tamaño de fuente en `%` (ePub).
 *      - Tabla de contenidos (TOC) desplegable, panel de marcadores/notas y
 *        selector rápido de calificación (1 a 5 estrellas).
 *   3. `PdfCanvasEngine`: Renderizador de alta nitidez (`devicePixelRatio`) sobre
 *      `pdfjs-dist`, navegación por teclado/toque, salto directo a página y emisión
 *      automática de `(pageNumber, progressPercent)`.
 *   4. `EpubRenditionEngine`: Renderizador adaptable sobre `epubjs`, inyección de
 *      temas CSS, restauración exacta del párrafo con `EPUB CFI` (`epubcfi(...)`),
 *      extracción de capítulos y selección de texto para crear subrayados/notas.
 */

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Maximize,
  Menu,
  Minimize,
  Minus,
  Plus,
  StickyNote,
  X,
} from 'lucide-react';
import {
  CloudProvider,
  LocalAnnotationRecord,
  LocalBookRecord,
  ReaderSyncEngine,
  ServerConflictPayload,
  localDB,
} from '../lib/offlineSyncEngine';
import { CloudLibraryCoordinator } from '../lib/cloudAdapters';

// ============================================================================
// 1. TIPOS Y CONFIGURACIÓN DE TEMAS DE LECTURA
// ============================================================================

export type ReaderThemeMode = 'light' | 'sepia' | 'dark';

export interface TocChapterItem {
  id: string;
  label: string;
  href: string;
}

export interface UnifiedBookReaderProps {
  bookId: string;
  coordinator: CloudLibraryCoordinator;
  syncEngine: ReaderSyncEngine;
  apiBaseUrl: string;
  getAuthToken: () => string | null;
  onClose: () => void;
  onConnectCloud?: (provider: CloudProvider) => void;
}

const THEME_PALETTES: Record<
  ReaderThemeMode,
  {
    name: string;
    bg: string;
    surface: string;
    text: string;
    muted: string;
    border: string;
    accent: string;
    pdfCanvasFilter: string;
  }
> = {
  light: {
    name: 'Claro',
    bg: '#F8FAFC',
    surface: '#FFFFFF',
    text: '#0F172A',
    muted: '#64748B',
    border: '#E2E8F0',
    accent: '#2563EB',
    pdfCanvasFilter: 'none',
  },
  sepia: {
    name: 'Sepia',
    bg: '#F4ECD8',
    surface: '#FAF4E4',
    text: '#3B2F2F',
    muted: '#7A6855',
    border: '#E4D5B7',
    accent: '#B45309',
    pdfCanvasFilter: 'sepia(0.38) contrast(0.96) brightness(0.98)',
  },
  dark: {
    name: 'Oscuro',
    bg: '#0B0F17',
    surface: '#161E2E',
    text: '#E2E8F0',
    muted: '#94A3B8',
    border: '#263248',
    accent: '#60A5FA',
    pdfCanvasFilter: 'invert(0.9) hue-rotate(180deg) contrast(0.92)',
  },
};

// ============================================================================
// 2. COMPONENTE PRINCIPAL: UnifiedBookReader
// ============================================================================

export const UnifiedBookReader: React.FC<UnifiedBookReaderProps> = ({
  bookId,
  coordinator,
  syncEngine,
  apiBaseUrl,
  getAuthToken,
  onClose,
  onConnectCloud,
}) => {
  // Estado del libro y su binario
  const [book, setBook] = useState<LocalBookRecord | null>(null);
  const [binaryBuffer, setBinaryBuffer] = useState<ArrayBuffer | null>(null);
  const [downloadPercent, setDownloadPercent] = useState<number>(0);
  const [isLoadingBinary, setIsLoadingBinary] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Preferencias visuales persistidas en localStorage
  const [theme, setTheme] = useState<ReaderThemeMode>(() => {
    if (typeof window !== 'undefined') {
      return (localStorage.getItem('cloud_reader_theme') as ReaderThemeMode) || 'sepia';
    }
    return 'sepia';
  });
  const [fontSizePercent, setFontSizePercent] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      return Number(localStorage.getItem('cloud_reader_font_size') || 105);
    }
    return 105;
  });
  // Multiplicador de zoom relativo al ancho de pantalla (1.0 = 100% ajustado al ancho)
  const [pdfZoomFactor, setPdfZoomFactor] = useState<number>(1.0);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);

  // Estado de navegación y paneles laterales
  const [currentLocation, setCurrentLocation] = useState<string>('1');
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [tocItems, setTocItems] = useState<TocChapterItem[]>([]);
  const [annotations, setAnnotations] = useState<LocalAnnotationRecord[]>([]);
  const [activeDrawer, setActiveDrawer] = useState<'none' | 'toc' | 'annotations' | 'settings'>('none');
  const [newNoteText, setNewNoteText] = useState<string>('');
  const [pendingHighlightText, setPendingHighlightText] = useState<string>('');
  const [conflictAlert, setConflictAlert] = useState<ServerConflictPayload | null>(null);

  // Referencias del contenedor del lector y controles de navegación
  const readerContainerRef = useRef<HTMLDivElement | null>(null);
  const jumpToLocationRef = useRef<((targetLocation: string) => void) | null>(null);
  const pageNavRef = useRef<{ prev: () => void; next: () => void } | null>(null);

  const palette = THEME_PALETTES[theme];

  // Detectar cambio entre vista móvil y escritorio
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobile(mobile);
      if (!mobile) setIsMobileMenuOpen(false);
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Guardar preferencias de tema y tamaño de letra
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('cloud_reader_theme', theme);
      localStorage.setItem('cloud_reader_font_size', String(fontSizePercent));
    }
  }, [theme, fontSizePercent]);

  // Acciones rápidas de Zoom (PDF o ePub)
  const handleZoomOut = useCallback(() => {
    if (book?.format === 'epub') {
      setFontSizePercent((p) => Math.max(70, p - 10));
    } else {
      setPdfZoomFactor((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))));
    }
  }, [book?.format]);

  const handleZoomIn = useCallback(() => {
    if (book?.format === 'epub') {
      setFontSizePercent((p) => Math.min(200, p + 10));
    } else {
      setPdfZoomFactor((z) => Math.min(3.0, Number((z + 0.15).toFixed(2))));
    }
  }, [book?.format]);

  const handleZoomReset = useCallback(() => {
    if (book?.format === 'epub') {
      setFontSizePercent(105);
    } else {
      setPdfZoomFactor(1.0);
    }
  }, [book?.format]);

  // Alternar modo Pantalla Completa inmersivo (Fullscreen API + oculta barras innecesarias)
  const toggleFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element;
      webkitExitFullscreen?: () => Promise<void>;
    };
    const isNativeFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);

    if (!isFullscreen) {
      setActiveDrawer('none');
      setIsMobileMenuOpen(false);
      setIsFullscreen(true);
      try {
        const target = (readerContainerRef.current || document.documentElement) as HTMLElement & {
          webkitRequestFullscreen?: () => Promise<void>;
        };
        if (target.requestFullscreen) {
          await target.requestFullscreen();
        } else if (target.webkitRequestFullscreen) {
          await target.webkitRequestFullscreen();
        }
      } catch {
        // En iOS Safari u otros navegadores sin Fullscreen API, mantenemos igual el modo inmersivo sin barras
      }
    } else {
      setIsFullscreen(false);
      if (isNativeFs) {
        try {
          if (doc.exitFullscreen) {
            await doc.exitFullscreen();
          } else if (doc.webkitExitFullscreen) {
            await doc.webkitExitFullscreen();
          }
        } catch {}
      }
    }
  }, [isFullscreen]);

  // Mantener sincronizado el estado si el usuario sale de pantalla completa con Esc o el botón del navegador
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element };
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      setIsFullscreen(active);
      if (active) setActiveDrawer('none');
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
    };
  }, []);

  // Atajos de teclado en escritorio: F / F11 (pantalla completa), + / - / 0 (zoom), Esc (salir inmersivo)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      if (e.key === 'F11' || (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === '-') {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === '0' && !e.ctrlKey && !e.metaKey) {
        handleZoomReset();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleFullscreen, isFullscreen, handleZoomIn, handleZoomOut, handleZoomReset]);

  // 1. Cargar el libro desde caché offline o descargarlo de OneDrive / Google Drive
  useEffect(() => {
    let isMounted = true;

    async function loadBookAndAnnotations() {
      setIsLoadingBinary(true);
      setLoadError(null);
      setDownloadPercent(0);

      try {
        const { book: loadedBook, binary } = await coordinator.getOrDownloadBookForReading(
          bookId,
          (_loaded, _total, percent) => {
            if (isMounted) setDownloadPercent(percent);
          }
        );

        if (!isMounted) return;
        setBook(loadedBook);
        setBinaryBuffer(binary);
        setCurrentLocation(loadedBook.lastLocation || '1');
        setProgressPercent(loadedBook.progressPercent || 0);
        if (loadedBook.totalPages) setTotalPages(loadedBook.totalPages);

        // Cargar marcadores y subrayados desde Dexie.js local y luego refrescar desde el backend
        const localAnn = await localDB.annotations.where('bookId').equals(bookId).toArray();
        if (isMounted) setAnnotations(localAnn);

        const token = getAuthToken();
        if (token && navigator.onLine) {
          const res = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/api/books/${bookId}/annotations`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const data = await res.json();
            const serverAnn: LocalAnnotationRecord[] = (data.annotations || []).map((a: any) => ({
              id: a.id,
              bookId,
              location: a.location,
              highlightedText: a.highlightedText,
              note: a.note,
              color: a.color || 'yellow',
              createdAt: a.createdAt,
              pendingSync: false,
            }));
            await localDB.annotations.bulkPut(serverAnn);
            if (isMounted) setAnnotations(serverAnn);
          }
        }
      } catch (err: any) {
        if (isMounted) {
          setLoadError(err?.message || 'No se pudo cargar el archivo del libro.');
        }
      } finally {
        if (isMounted) setIsLoadingBinary(false);
      }
    }

    loadBookAndAnnotations();
    return () => {
      isMounted = false;
    };
  }, [bookId, coordinator, apiBaseUrl, getAuthToken]);

  // 2. Callback unificado cuando el usuario cambia de página en PDF.js o Epub.js
  const handleLocationUpdate = useCallback(
    async (nextLocation: string, nextPercent: number, detectedTotalPages?: number) => {
      const roundedPercent = Math.min(100, Math.max(0, Number(nextPercent.toFixed(2))));
      setCurrentLocation(nextLocation);
      setProgressPercent(roundedPercent);
      if (detectedTotalPages && detectedTotalPages > 0) {
        setTotalPages(detectedTotalPages);
      }

      const updated = await syncEngine.updateBookReadingState(
        bookId,
        {
          lastLocation: nextLocation,
          progressPercent: roundedPercent,
        },
        false // Usa el debounce automático de 2.5s configurado en ReaderSyncEngine
      );

      if (updated) {
        setBook(updated);
      }
    },
    [bookId, syncEngine]
  );

  // 3. Actualizar calificación (1-5 estrellas) inmediatamente desde el lector
  const handleRatingChange = async (newRating: number) => {
    if (!book) return;
    const updated = await syncEngine.updateBookReadingState(
      book.id,
      { rating: newRating },
      true // Envío inmediato
    );
    if (updated) setBook(updated);
  };

  // 4. Crear un nuevo marcador o nota en la página/CFI actual
  const handleSaveAnnotation = async () => {
    if (!book) return;
    const tempId = crypto.randomUUID();
    const record: LocalAnnotationRecord = {
      id: tempId,
      bookId: book.id,
      location: currentLocation,
      highlightedText: pendingHighlightText || undefined,
      note: newNoteText.trim() || 'Marcador de página',
      color: 'yellow',
      createdAt: new Date().toISOString(),
      pendingSync: true,
    };

    // Guardar primero en Dexie.js local
    await localDB.annotations.put(record);
    setAnnotations((prev) => [...prev, record]);
    setNewNoteText('');
    setPendingHighlightText('');

    // Intentar sincronizar con `POST /api/books/:bookId/annotations`
    const token = getAuthToken();
    if (token && navigator.onLine) {
      try {
        const res = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/api/books/${book.id}/annotations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            location: record.location,
            highlightedText: record.highlightedText,
            note: record.note,
            color: record.color,
          }),
        });
        if (res.ok) {
          const { annotation } = await res.json();
          await localDB.annotations.delete(tempId);
          const syncedRecord: LocalAnnotationRecord = {
            ...record,
            id: annotation.id,
            createdAt: annotation.createdAt,
            pendingSync: false,
          };
          await localDB.annotations.put(syncedRecord);
          setAnnotations((prev) => prev.map((a) => (a.id === tempId ? syncedRecord : a)));
        }
      } catch {
        // Queda marcado con pendingSync: true en Dexie.js
      }
    }
  };

  const handleDeleteAnnotation = async (annotationId: string) => {
    await localDB.annotations.delete(annotationId);
    setAnnotations((prev) => prev.filter((a) => a.id !== annotationId));

    const token = getAuthToken();
    if (token && navigator.onLine) {
      await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/api/annotations/${annotationId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
  };

  // Forzar sincronización inmediata al cerrar el lector (y salir de pantalla completa si está activa)
  const handleCloseReader = async () => {
    if (typeof document !== 'undefined') {
      const doc = document as Document & {
        webkitFullscreenElement?: Element;
        webkitExitFullscreen?: () => Promise<void>;
      };
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        try {
          if (doc.exitFullscreen) await doc.exitFullscreen();
          else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
        } catch {}
      }
    }
    if (book) {
      await syncEngine.updateBookReadingState(
        book.id,
        {
          lastLocation: currentLocation,
          progressPercent,
        },
        true
      );
    }
    onClose();
  };

  // ==========================================================================
  // RENDERIZADO DE PANTALLA DE CARGA / DESCARGA DESDE NUBE
  // ==========================================================================

  if (isLoadingBinary) {
    return (
      <div
        style={{
          backgroundColor: palette.bg,
          color: palette.text,
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
        }}
      >
        <div
          style={{
            maxWidth: '420px',
            width: '100%',
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            borderRadius: '16px',
            padding: '28px',
            textAlign: 'center',
          }}
        >
          <p style={{ fontSize: '16px', fontWeight: 600, marginBottom: '12px' }}>
            Preparando libro para lectura offline...
          </p>
          <div
            style={{
              height: '8px',
              width: '100%',
              backgroundColor: palette.border,
              borderRadius: '999px',
              overflow: 'hidden',
              marginBottom: '10px',
            }}
          >
            <div
              style={{
                height: '100%',
                width: `${downloadPercent}%`,
                backgroundColor: palette.accent,
                transition: 'width 0.2s ease',
              }}
            />
          </div>
          <p style={{ fontSize: '13px', color: palette.muted }}>
            {downloadPercent > 0
              ? `${downloadPercent}% descargado y verificado con SHA-256`
              : 'Verificando caché local IndexedDB / Capacitor...'}
          </p>
        </div>
      </div>
    );
  }

  if (loadError || !book || !binaryBuffer) {
    const inferredProvider: CloudProvider =
      loadError?.toLowerCase().includes('onedrive') ? 'onedrive' : 'gdrive';
    const showConnectCloudBtn =
      Boolean(onConnectCloud) &&
      Boolean(loadError && /conectada|expiró|vincular|gdrive|onedrive/i.test(loadError));

    return (
      <div
        style={{
          backgroundColor: palette.bg,
          color: palette.text,
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
        }}
      >
        <div
          style={{
            maxWidth: '460px',
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            borderRadius: '16px',
            padding: '28px',
            textAlign: 'center',
          }}
        >
          <h3 style={{ fontSize: '18px', fontWeight: 600, marginBottom: '8px' }}>
            No se pudo abrir el libro
          </h3>
          <p style={{ fontSize: '14px', color: palette.muted, marginBottom: '20px' }}>
            {loadError || 'El binario del archivo no está disponible.'}
          </p>
          <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
            {showConnectCloudBtn && onConnectCloud && (
              <button
                onClick={() => onConnectCloud(inferredProvider)}
                style={{
                  padding: '10px 20px',
                  borderRadius: '10px',
                  backgroundColor: '#15803D',
                  color: '#FFFFFF',
                  border: 'none',
                  cursor: 'pointer',
                  fontWeight: 500,
                }}
              >
                Conectar {inferredProvider === 'onedrive' ? 'OneDrive' : 'Google Drive'}
              </button>
            )}
            <button
              onClick={onClose}
              style={{
                padding: '10px 20px',
                borderRadius: '10px',
                backgroundColor: palette.accent,
                color: '#FFFFFF',
                border: 'none',
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              Volver a la biblioteca
            </button>
          </div>
        </div>
      </div>
    );
  }

  const zoomDisplayLabel =
    book.format === 'pdf' ? `${Math.round(pdfZoomFactor * 100)}%` : `${fontSizePercent}%`;
  const currentPdfPageNum = parseInt(currentLocation, 10) || 1;

  return (
    <div
      ref={readerContainerRef}
      style={{
        backgroundColor: palette.bg,
        color: palette.text,
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        height: '100dvh',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        zIndex: 50,
      }}
    >
      {/* ====================================================================
          BARRA SUPERIOR DEL LECTOR (Responsiva móvil/PC; oculta en Pantalla Completa)
      ==================================================================== */}
      {!isFullscreen && (
        <header
          style={{
            height: isMobile ? '52px' : '58px',
            backgroundColor: palette.surface,
            borderBottom: `1px solid ${palette.border}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: isMobile ? '0 10px' : '0 16px',
            gap: isMobile ? '8px' : '12px',
            flexShrink: 0,
            position: 'relative',
            zIndex: 30,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '8px' : '12px', minWidth: 0, flex: 1 }}>
            <button
              onClick={handleCloseReader}
              title="Guardar y volver a la biblioteca"
              aria-label="Volver a la biblioteca"
              style={{
                padding: isMobile ? '7px' : '7px 12px',
                borderRadius: '8px',
                border: `1px solid ${palette.border}`,
                backgroundColor: 'transparent',
                color: palette.text,
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                flexShrink: 0,
              }}
            >
              <ArrowLeft size={16} />
              {!isMobile && <span>Biblioteca</span>}
            </button>

            <div style={{ minWidth: 0, flex: 1 }}>
              <h1
                style={{
                  fontSize: isMobile ? '14px' : '15px',
                  fontWeight: 600,
                  margin: 0,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {book.title}
              </h1>
              {!isMobile && (
                <span
                  style={{
                    fontSize: '12px',
                    color: palette.muted,
                    display: 'block',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {book.format.toUpperCase()} • {book.provider === 'onedrive' ? 'OneDrive' : 'Google Drive'} •{' '}
                  {book.isCachedOffline ? 'Disponible Offline' : 'En línea'}
                </span>
              )}
            </div>
          </div>

          {/* Acciones rápidas: en escritorio todo visible; en móvil solo Aa + Menú ☰ */}
          {isMobile ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
              <button
                onClick={() => {
                  setIsMobileMenuOpen(false);
                  setActiveDrawer(activeDrawer === 'settings' ? 'none' : 'settings');
                }}
                title="Apariencia y tema"
                aria-label="Apariencia y tema"
                style={{
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: `1px solid ${activeDrawer === 'settings' ? palette.accent : palette.border}`,
                  backgroundColor: activeDrawer === 'settings' ? palette.accent : 'transparent',
                  color: activeDrawer === 'settings' ? '#FFFFFF' : palette.text,
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: 600,
                }}
              >
                Aa
              </button>

              <button
                onClick={() => {
                  setActiveDrawer('none');
                  setIsMobileMenuOpen((prev) => !prev);
                }}
                title="Menú del libro"
                aria-label="Menú del libro"
                style={{
                  padding: '7px',
                  borderRadius: '8px',
                  border: `1px solid ${isMobileMenuOpen ? palette.accent : palette.border}`,
                  backgroundColor: isMobileMenuOpen ? palette.accent : 'transparent',
                  color: isMobileMenuOpen ? '#FFFFFF' : palette.text,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {isMobileMenuOpen ? <X size={17} /> : <Menu size={17} />}
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              {/* Estrellas de calificación rápida */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '2px',
                  padding: '4px 8px',
                  borderRadius: '8px',
                  border: `1px solid ${palette.border}`,
                }}
                title="Calificar libro"
              >
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    onClick={() => handleRatingChange(star)}
                    style={{
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '15px',
                      color: (book.rating || 0) >= star ? '#F59E0B' : palette.muted,
                      padding: '0 2px',
                    }}
                  >
                    ★
                  </button>
                ))}
              </div>

              {book.format === 'epub' && (
                <button
                  onClick={() => setActiveDrawer(activeDrawer === 'toc' ? 'none' : 'toc')}
                  style={{
                    padding: '7px 12px',
                    borderRadius: '8px',
                    border: `1px solid ${palette.border}`,
                    backgroundColor: activeDrawer === 'toc' ? palette.accent : 'transparent',
                    color: activeDrawer === 'toc' ? '#FFFFFF' : palette.text,
                    cursor: 'pointer',
                    fontSize: '13px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  Capítulos ({tocItems.length})
                </button>
              )}

              <button
                onClick={() => setActiveDrawer(activeDrawer === 'annotations' ? 'none' : 'annotations')}
                style={{
                  padding: '7px 12px',
                  borderRadius: '8px',
                  border: `1px solid ${palette.border}`,
                  backgroundColor: activeDrawer === 'annotations' ? palette.accent : 'transparent',
                  color: activeDrawer === 'annotations' ? '#FFFFFF' : palette.text,
                  cursor: 'pointer',
                  fontSize: '13px',
                  whiteSpace: 'nowrap',
                }}
              >
                Notas ({annotations.length})
              </button>

              <button
                onClick={() => setActiveDrawer(activeDrawer === 'settings' ? 'none' : 'settings')}
                style={{
                  padding: '7px 12px',
                  borderRadius: '8px',
                  border: `1px solid ${palette.border}`,
                  backgroundColor: activeDrawer === 'settings' ? palette.accent : 'transparent',
                  color: activeDrawer === 'settings' ? '#FFFFFF' : palette.text,
                  cursor: 'pointer',
                  fontSize: '13px',
                  whiteSpace: 'nowrap',
                }}
              >
                Aa / Tema
              </button>
            </div>
          )}

          {/* MENÚ DESPLEGABLE MÓVIL (Info de nube, Calificación, Capítulos, Notas) */}
          {isMobile && isMobileMenuOpen && (
            <>
              <div
                onClick={() => setIsMobileMenuOpen(false)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  top: '52px',
                  backgroundColor: 'rgba(0, 0, 0, 0.35)',
                  zIndex: 35,
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  top: '52px',
                  right: '10px',
                  width: '260px',
                  maxWidth: 'calc(100vw - 20px)',
                  backgroundColor: palette.surface,
                  border: `1px solid ${palette.border}`,
                  borderRadius: '12px',
                  boxShadow: '0 12px 32px rgba(0, 0, 0, 0.25)',
                  padding: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  zIndex: 40,
                }}
              >
                <div
                  style={{
                    fontSize: '12px',
                    color: palette.muted,
                    paddingBottom: '8px',
                    borderBottom: `1px solid ${palette.border}`,
                  }}
                >
                  {book.format.toUpperCase()} • {book.provider === 'onedrive' ? 'OneDrive' : 'Google Drive'} •{' '}
                  {book.isCachedOffline ? 'Offline' : 'En línea'}
                </div>

                {/* Calificación 1-5 estrellas */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '4px 2px',
                  }}
                >
                  <span style={{ fontSize: '13px', color: palette.text, fontWeight: 500 }}>
                    Calificación
                  </span>
                  <div style={{ display: 'flex', gap: '4px' }}>
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        onClick={() => handleRatingChange(star)}
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: '18px',
                          color: (book.rating || 0) >= star ? '#F59E0B' : palette.muted,
                          padding: '0 2px',
                        }}
                      >
                        ★
                      </button>
                    ))}
                  </div>
                </div>

                {book.format === 'epub' && (
                  <button
                    onClick={() => {
                      setIsMobileMenuOpen(false);
                      setActiveDrawer('toc');
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      width: '100%',
                      padding: '10px',
                      borderRadius: '8px',
                      border: `1px solid ${palette.border}`,
                      backgroundColor: 'transparent',
                      color: palette.text,
                      cursor: 'pointer',
                      fontSize: '13px',
                      fontWeight: 500,
                      textAlign: 'left',
                    }}
                  >
                    <BookOpen size={16} />
                    <span>Capítulos ({tocItems.length})</span>
                  </button>
                )}

                <button
                  onClick={() => {
                    setIsMobileMenuOpen(false);
                    setActiveDrawer('annotations');
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    width: '100%',
                    padding: '10px',
                    borderRadius: '8px',
                    border: `1px solid ${palette.border}`,
                    backgroundColor: 'transparent',
                    color: palette.text,
                    cursor: 'pointer',
                    fontSize: '13px',
                    fontWeight: 500,
                    textAlign: 'left',
                  }}
                >
                  <StickyNote size={16} />
                  <span>Notas y marcadores ({annotations.length})</span>
                </button>
              </div>
            </>
          )}
        </header>
      )}

      {/* ====================================================================
          BANNER DE RESOLUCIÓN DE CONFLICTO MULTI-DISPOSITIVO (Si aplica)
      ==================================================================== */}
      {!isFullscreen && conflictAlert && (
        <div
          style={{
            backgroundColor: '#FEF3C7',
            color: '#92400E',
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '13px',
            borderBottom: '1px solid #F59E0B',
          }}
        >
          <span>
            Otro dispositivo guardó un progreso más reciente ({conflictAlert.serverState.progressPercent}%).
            ¿Deseas saltar a esa posición?
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={async () => {
                const targetLoc = conflictAlert.serverState.lastLocation;
                await syncEngine.resolveReadingConflict(
                  book.id,
                  'use_server',
                  conflictAlert.serverState
                );
                jumpToLocationRef.current?.(targetLoc);
                setConflictAlert(null);
              }}
              style={{
                padding: '4px 10px',
                borderRadius: '6px',
                backgroundColor: '#D97706',
                color: '#FFFFFF',
                border: 'none',
                cursor: 'pointer',
              }}
            >
              Ir a página reciente
            </button>
            <button
              onClick={async () => {
                await syncEngine.resolveReadingConflict(book.id, 'keep_local');
                setConflictAlert(null);
              }}
              style={{
                padding: '4px 10px',
                borderRadius: '6px',
                backgroundColor: 'transparent',
                color: '#92400E',
                border: '1px solid #D97706',
                cursor: 'pointer',
              }}
            >
              Mantener posición actual
            </button>
          </div>
        </div>
      )}

      {/* ====================================================================
          CUERPO PRINCIPAL: VISOR PDF.JS O EPUB.JS + PANEL LATERAL OPCIONAL
      ==================================================================== */}
      <div style={{ flex: 1, display: 'flex', position: 'relative', overflow: 'hidden' }}>
        <main style={{ flex: 1, height: '100%', overflow: 'hidden', position: 'relative' }}>
          {book.format === 'pdf' ? (
            <PdfCanvasEngine
              binaryBuffer={binaryBuffer}
              initialPage={parseInt(book.lastLocation, 10) || 1}
              zoomFactor={pdfZoomFactor}
              theme={theme}
              isFullscreen={isFullscreen}
              isMobile={isMobile}
              onLocationChange={handleLocationUpdate}
              registerJumpHandler={(fn) => {
                jumpToLocationRef.current = fn;
              }}
              registerNavHandlers={(handlers) => {
                pageNavRef.current = handlers;
              }}
            />
          ) : (
            <EpubRenditionEngine
              binaryBuffer={binaryBuffer}
              initialCfi={book.lastLocation !== '1' ? book.lastLocation : undefined}
              theme={theme}
              fontSizePercent={fontSizePercent}
              isFullscreen={isFullscreen}
              onLocationChange={(cfi, percent) => handleLocationUpdate(cfi, percent)}
              onTocLoaded={setTocItems}
              onTextSelected={(selectedText, cfiRange) => {
                setPendingHighlightText(selectedText);
                setCurrentLocation(cfiRange);
                setActiveDrawer('annotations');
              }}
              registerJumpHandler={(fn) => {
                jumpToLocationRef.current = fn;
              }}
              registerNavHandlers={(handlers) => {
                pageNavRef.current = handlers;
              }}
            />
          )}
        </main>

        {/* PANEL LATERAL DESPLEGABLE (En móvil superpuesto; oculto en Pantalla Completa) */}
        {!isFullscreen && activeDrawer !== 'none' && (
          <>
            {isMobile && (
              <div
                onClick={() => setActiveDrawer('none')}
                style={{
                  position: 'absolute',
                  inset: 0,
                  backgroundColor: 'rgba(0, 0, 0, 0.35)',
                  zIndex: 20,
                }}
              />
            )}
            <aside
              style={{
                width: '320px',
                maxWidth: '85vw',
                height: '100%',
                backgroundColor: palette.surface,
                borderLeft: `1px solid ${palette.border}`,
                padding: '16px',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '16px',
                boxSizing: 'border-box',
                ...(isMobile
                  ? {
                      position: 'absolute',
                      top: 0,
                      right: 0,
                      bottom: 0,
                      zIndex: 25,
                      boxShadow: '-8px 0 24px rgba(0, 0, 0, 0.22)',
                    }
                  : {}),
              }}
            >
              {isMobile && (
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '-8px' }}>
                  <button
                    onClick={() => setActiveDrawer('none')}
                    aria-label="Cerrar panel"
                    style={{
                      background: 'none',
                      border: `1px solid ${palette.border}`,
                      borderRadius: '8px',
                      color: palette.text,
                      padding: '4px 8px',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                    }}
                  >
                    <X size={16} />
                  </button>
                </div>
              )}
            {activeDrawer === 'settings' && (
              <div>
                <h3 style={{ fontSize: '15px', fontWeight: 600, marginBottom: '12px' }}>
                  Apariencia de lectura
                </h3>
                <div style={{ display: 'flex', gap: '8px', marginBottom: '20px' }}>
                  {(['light', 'sepia', 'dark'] as ReaderThemeMode[]).map((mode) => (
                    <button
                      key={mode}
                      onClick={() => setTheme(mode)}
                      style={{
                        flex: 1,
                        padding: '10px',
                        borderRadius: '8px',
                        border:
                          theme === mode
                            ? `2px solid ${palette.accent}`
                            : `1px solid ${palette.border}`,
                        backgroundColor: THEME_PALETTES[mode].bg,
                        color: THEME_PALETTES[mode].text,
                        cursor: 'pointer',
                        fontWeight: 500,
                        fontSize: '13px',
                      }}
                    >
                      {THEME_PALETTES[mode].name}
                    </button>
                  ))}
                </div>

                {book.format === 'epub' ? (
                  <div>
                    <label
                      style={{
                        display: 'block',
                        fontSize: '13px',
                        color: palette.muted,
                        marginBottom: '8px',
                      }}
                    >
                      Tamaño de fuente ({fontSizePercent}%)
                    </label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={() => setFontSizePercent((p) => Math.max(75, p - 10))}
                        style={{
                          flex: 1,
                          padding: '8px',
                          borderRadius: '8px',
                          border: `1px solid ${palette.border}`,
                          background: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                        }}
                      >
                        A-
                      </button>
                      <button
                        onClick={() => setFontSizePercent((p) => Math.min(180, p + 10))}
                        style={{
                          flex: 1,
                          padding: '8px',
                          borderRadius: '8px',
                          border: `1px solid ${palette.border}`,
                          background: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                        }}
                      >
                        A+
                      </button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label
                      style={{
                        display: 'block',
                        fontSize: '13px',
                        color: palette.muted,
                        marginBottom: '8px',
                      }}
                    >
                      Zoom del PDF ({Math.round(pdfZoomFactor * 100)}%)
                    </label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={handleZoomOut}
                        style={{
                          flex: 1,
                          padding: '8px',
                          borderRadius: '8px',
                          border: `1px solid ${palette.border}`,
                          background: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                        }}
                      >
                        Zoom -
                      </button>
                      <button
                        onClick={handleZoomReset}
                        style={{
                          padding: '8px 10px',
                          borderRadius: '8px',
                          border: `1px solid ${palette.border}`,
                          background: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                          fontSize: '12px',
                        }}
                      >
                        Ajustar
                      </button>
                      <button
                        onClick={handleZoomIn}
                        style={{
                          flex: 1,
                          padding: '8px',
                          borderRadius: '8px',
                          border: `1px solid ${palette.border}`,
                          background: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                        }}
                      >
                        Zoom +
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeDrawer === 'toc' && (
              <div>
                <h3 style={{ fontSize: '15px', fontWeight: 600, marginBottom: '12px' }}>
                  Tabla de Capítulos
                </h3>
                {tocItems.length === 0 ? (
                  <p style={{ fontSize: '13px', color: palette.muted }}>
                    Este libro no incluye tabla de capítulos estructurada.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {tocItems.map((item) => (
                      <button
                        key={item.id}
                        onClick={() => {
                          jumpToLocationRef.current?.(item.href);
                          setActiveDrawer('none');
                        }}
                        style={{
                          textAlign: 'left',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          border: 'none',
                          backgroundColor: 'transparent',
                          color: palette.text,
                          cursor: 'pointer',
                          fontSize: '13px',
                        }}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeDrawer === 'annotations' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 600, margin: 0 }}>
                  Marcadores y Notas
                </h3>

                {pendingHighlightText && (
                  <blockquote
                    style={{
                      margin: 0,
                      padding: '8px 10px',
                      borderLeft: `3px solid ${palette.accent}`,
                      fontSize: '12px',
                      color: palette.muted,
                      backgroundColor: palette.bg,
                      borderRadius: '4px',
                    }}
                  >
                    "{pendingHighlightText}"
                  </blockquote>
                )}

                <textarea
                  value={newNoteText}
                  onChange={(e) => setNewNoteText(e.target.value)}
                  placeholder="Escribe una nota o deja vacío para guardar marcador en la posición actual..."
                  rows={3}
                  style={{
                    width: '100%',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: `1px solid ${palette.border}`,
                    backgroundColor: palette.bg,
                    color: palette.text,
                    fontSize: '13px',
                    resize: 'vertical',
                  }}
                />
                <button
                  onClick={handleSaveAnnotation}
                  style={{
                    padding: '8px 14px',
                    borderRadius: '8px',
                    backgroundColor: palette.accent,
                    color: '#FFFFFF',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '13px',
                    fontWeight: 500,
                  }}
                >
                  + Guardar marcador en esta posición
                </button>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
                  {annotations.map((ann) => (
                    <div
                      key={ann.id}
                      style={{
                        padding: '10px',
                        borderRadius: '8px',
                        border: `1px solid ${palette.border}`,
                        backgroundColor: palette.bg,
                        fontSize: '13px',
                      }}
                    >
                      {ann.highlightedText && (
                        <p
                          style={{
                            fontStyle: 'italic',
                            fontSize: '12px',
                            color: palette.muted,
                            margin: '0 0 6px 0',
                          }}
                        >
                          "{ann.highlightedText}"
                        </p>
                      )}
                      <p style={{ margin: '0 0 8px 0' }}>{ann.note}</p>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          fontSize: '11px',
                          color: palette.muted,
                        }}
                      >
                        <button
                          onClick={() => jumpToLocationRef.current?.(ann.location)}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: palette.accent,
                            cursor: 'pointer',
                            padding: 0,
                            fontWeight: 500,
                          }}
                        >
                          Ir a posición →
                        </button>
                        <button
                          onClick={() => handleDeleteAnnotation(ann.id)}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#EF4444',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          Eliminar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            </aside>
          </>
        )}
      </div>

      {/* ====================================================================
          BARRA INFERIOR DE NAVEGACIÓN (Progreso + Zoom + Fullscreen + Flechas a la derecha)
      ==================================================================== */}
      <footer
        style={{
          backgroundColor: palette.surface,
          borderTop: `1px solid ${palette.border}`,
          display: 'flex',
          flexDirection: 'column',
          flexShrink: 0,
          zIndex: 30,
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        {/* Barra fina de progreso a todo lo ancho */}
        <div
          style={{
            width: '100%',
            height: '3px',
            backgroundColor: palette.border,
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: `${progressPercent}%`,
              height: '100%',
              backgroundColor: palette.accent,
              transition: 'width 0.2s ease',
            }}
          />
        </div>

        {/* Fila única compacta: Progreso (izq) | Zoom (centro) | Fullscreen + Flechas ‹ › (der, pulgar derecho) */}
        <div
          style={{
            height: '48px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: isMobile ? '0 8px' : '0 16px',
            gap: isMobile ? '6px' : '12px',
            fontSize: '12px',
            color: palette.muted,
          }}
        >
          {/* Izquierda: Página / Porcentaje */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              minWidth: 0,
              whiteSpace: 'nowrap',
            }}
          >
            {book.format === 'pdf' ? (
              <>
                <span style={{ color: palette.text, fontWeight: 600 }}>
                  {currentLocation}/{totalPages}
                </span>
                {!isMobile && <span>•</span>}
                <span style={{ fontSize: isMobile ? '11px' : '12px' }}>
                  {Math.round(progressPercent)}%
                </span>
              </>
            ) : (
              <span style={{ color: palette.text, fontWeight: 600 }}>
                {progressPercent.toFixed(isMobile ? 1 : 2)}%
              </span>
            )}
          </div>

          {/* Centro: Zoom Out / % (reset) / Zoom In */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              border: `1px solid ${palette.border}`,
              borderRadius: '8px',
              overflow: 'hidden',
              flexShrink: 0,
            }}
          >
            <button
              onClick={handleZoomOut}
              title="Alejar (tecla -)"
              aria-label="Alejar"
              style={{
                width: '32px',
                height: '32px',
                border: 'none',
                borderRight: `1px solid ${palette.border}`,
                backgroundColor: 'transparent',
                color: palette.text,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Minus size={14} />
            </button>
            <button
              onClick={handleZoomReset}
              title="Restablecer zoom / ajustar a pantalla (tecla 0)"
              style={{
                height: '32px',
                padding: '0 6px',
                border: 'none',
                backgroundColor: 'transparent',
                color: palette.text,
                cursor: 'pointer',
                fontSize: '11px',
                fontWeight: 600,
                minWidth: '42px',
                textAlign: 'center',
              }}
            >
              {zoomDisplayLabel}
            </button>
            <button
              onClick={handleZoomIn}
              title="Acercar (tecla +)"
              aria-label="Acercar"
              style={{
                width: '32px',
                height: '32px',
                border: 'none',
                borderLeft: `1px solid ${palette.border}`,
                backgroundColor: 'transparent',
                color: palette.text,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Plus size={14} />
            </button>
          </div>

          {/* Derecha: Icono de Pantalla Completa (sin texto) + Flechas Anterior / Siguiente para pulgar derecho */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
            <button
              onClick={toggleFullscreen}
              title={isFullscreen ? 'Salir de pantalla completa (Esc / F11)' : 'Pantalla completa (F / F11)'}
              aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '8px',
                border: `1px solid ${isFullscreen ? palette.accent : palette.border}`,
                backgroundColor: isFullscreen ? palette.accent : 'transparent',
                color: isFullscreen ? '#FFFFFF' : palette.text,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
            </button>

            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <button
                onClick={() => pageNavRef.current?.prev()}
                disabled={book.format === 'pdf' && currentPdfPageNum <= 1}
                title="Página anterior"
                aria-label="Página anterior"
                style={{
                  width: '38px',
                  height: '34px',
                  borderRadius: '8px',
                  border: `1px solid ${palette.border}`,
                  backgroundColor: 'transparent',
                  color:
                    book.format === 'pdf' && currentPdfPageNum <= 1
                      ? palette.muted
                      : palette.text,
                  opacity: book.format === 'pdf' && currentPdfPageNum <= 1 ? 0.45 : 1,
                  cursor:
                    book.format === 'pdf' && currentPdfPageNum <= 1
                      ? 'not-allowed'
                      : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <ChevronLeft size={19} />
              </button>
              <button
                onClick={() => pageNavRef.current?.next()}
                disabled={book.format === 'pdf' && currentPdfPageNum >= totalPages}
                title="Página siguiente"
                aria-label="Página siguiente"
                style={{
                  width: '38px',
                  height: '34px',
                  borderRadius: '8px',
                  border: 'none',
                  backgroundColor:
                    book.format === 'pdf' && currentPdfPageNum >= totalPages
                      ? palette.border
                      : palette.accent,
                  color:
                    book.format === 'pdf' && currentPdfPageNum >= totalPages
                      ? palette.muted
                      : '#FFFFFF',
                  cursor:
                    book.format === 'pdf' && currentPdfPageNum >= totalPages
                      ? 'not-allowed'
                      : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <ChevronRight size={19} />
              </button>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
};

// ============================================================================
// 3. SUB-MOTOR 1: PdfCanvasEngine (Renderizado PDF.js sobre HTML5 Canvas)
// ============================================================================

interface PdfCanvasEngineProps {
  binaryBuffer: ArrayBuffer;
  initialPage: number;
  zoomFactor: number;
  theme: ReaderThemeMode;
  isFullscreen: boolean;
  isMobile: boolean;
  onLocationChange: (pageString: string, percent: number, totalPages: number) => void;
  registerJumpHandler: (fn: (targetPage: string) => void) => void;
  registerNavHandlers: (handlers: { prev: () => void; next: () => void }) => void;
}

const PdfCanvasEngine: React.FC<PdfCanvasEngineProps> = ({
  binaryBuffer,
  initialPage,
  zoomFactor,
  theme,
  isFullscreen,
  isMobile,
  onLocationChange,
  registerJumpHandler,
  registerNavHandlers,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<any>(null);
  const renderTaskRef = useRef<any>(null);

  const [currentPage, setCurrentPage] = useState<number>(initialPage || 1);
  const [numPages, setNumPages] = useState<number>(1);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 800
  );
  const palette = THEME_PALETTES[theme];

  // Medir ancho real del contenedor (rotación móvil, fullscreen, paneles laterales)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, [isFullscreen]);

  // Cargar documento binario en PDF.js
  useEffect(() => {
    let isCancelled = false;

    async function initPdf() {
      const pdfjsLib = await import('pdfjs-dist');
      if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.mjs`;
      }

      // PDF.js transfiere el ArrayBuffer al Web Worker; pasamos una copia (.slice(0))
      const loadingTask = pdfjsLib.getDocument({ data: binaryBuffer.slice(0) });
      const pdfDoc = await loadingTask.promise;
      if (isCancelled) return;

      pdfDocRef.current = pdfDoc;
      setNumPages(pdfDoc.numPages);
      const startPage = Math.min(Math.max(1, initialPage || 1), pdfDoc.numPages);
      setCurrentPage(startPage);
    }

    initPdf().catch(console.error);
    return () => {
      isCancelled = true;
    };
  }, [binaryBuffer, initialPage]);

  // Renderizar la página actual ajustada automáticamente al ancho + zoomFactor
  useEffect(() => {
    let isCancelled = false;

    async function renderCurrentPage() {
      const pdfDoc = pdfDocRef.current;
      const canvas = canvasRef.current;
      if (!pdfDoc || !canvas) return;

      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
      }

      const page = await pdfDoc.getPage(currentPage);
      if (isCancelled) return;

      const unscaledViewport = page.getViewport({ scale: 1 });
      const horizPadding = isMobile ? 16 : 32;
      const availableWidth = Math.max(240, containerWidth - horizPadding);
      const fitScale = availableWidth / unscaledViewport.width;
      const baseScale = isMobile ? fitScale : Math.min(fitScale, 1.35);
      const effectiveScale = Math.max(0.3, baseScale * zoomFactor);

      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const viewport = page.getViewport({ scale: effectiveScale * dpr });

      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.width = `${viewport.width / dpr}px`;
      canvas.style.height = `${viewport.height / dpr}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const renderTask = page.render({
        canvasContext: ctx,
        viewport,
      });
      renderTaskRef.current = renderTask;

      await renderTask.promise;
      if (isCancelled) return;

      const percent = (currentPage / pdfDoc.numPages) * 100;
      onLocationChange(String(currentPage), percent, pdfDoc.numPages);
    }

    renderCurrentPage().catch(() => {});
    return () => {
      isCancelled = true;
    };
  }, [currentPage, zoomFactor, numPages, containerWidth, isMobile, onLocationChange]);

  const goToPage = useCallback(
    (targetPage: number) => {
      if (!pdfDocRef.current) return;
      const clamped = Math.min(Math.max(1, targetPage), pdfDocRef.current.numPages);
      setCurrentPage(clamped);
      if (containerRef.current) {
        containerRef.current.scrollTop = 0;
      }
    },
    []
  );

  useEffect(() => {
    registerJumpHandler((target: string) => {
      const parsed = parseInt(target, 10);
      if (!isNaN(parsed)) goToPage(parsed);
    });
  }, [goToPage, registerJumpHandler]);

  useEffect(() => {
    registerNavHandlers({
      prev: () => goToPage(currentPage - 1),
      next: () => goToPage(currentPage + 1),
    });
  }, [currentPage, goToPage, registerNavHandlers]);

  // Navegación con flechas del teclado en escritorio
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        goToPage(currentPage + 1);
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        goToPage(currentPage - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentPage, goToPage]);

  return (
    <div
      ref={containerRef}
      style={{
        height: '100%',
        width: '100%',
        overflow: 'auto',
        display: 'flex',
        flexDirection: 'column',
        padding: isFullscreen ? '8px' : isMobile ? '10px 8px' : '20px 16px',
        position: 'relative',
        boxSizing: 'border-box',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          filter: palette.pdfCanvasFilter,
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.16)',
          borderRadius: '4px',
          flexShrink: 0,
          display: 'block',
          margin: '0 auto',
        }}
      />
    </div>
  );
};

// ============================================================================
// 4. SUB-MOTOR 2: EpubRenditionEngine (Renderizado Epub.js con EPUB CFI)
// ============================================================================

interface EpubRenditionEngineProps {
  binaryBuffer: ArrayBuffer;
  initialCfi?: string;
  theme: ReaderThemeMode;
  fontSizePercent: number;
  isFullscreen: boolean;
  onLocationChange: (cfi: string, percent: number) => void;
  onTocLoaded: (chapters: TocChapterItem[]) => void;
  onTextSelected: (selectedText: string, cfiRange: string) => void;
  registerJumpHandler: (fn: (targetCfiOrHref: string) => void) => void;
  registerNavHandlers: (handlers: { prev: () => void; next: () => void }) => void;
}

const EPUB_THEME_STYLES: Record<ReaderThemeMode, { bg: string; text: string; link: string }> = {
  light: { bg: '#FFFFFF', text: '#0F172A', link: '#2563EB' },
  sepia: { bg: '#FAF4E4', text: '#3B2F2F', link: '#9A3412' },
  dark: { bg: '#161E2E', text: '#E2E8F0', link: '#93C5FD' },
};

function injectEpubThemeStyle(doc: Document | null | undefined, mode: ReaderThemeMode): void {
  if (!doc || !doc.head) return;
  const colors = EPUB_THEME_STYLES[mode];
  const styleId = 'cloud-reader-epub-theme-override';
  let styleEl = doc.getElementById(styleId) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = styleId;
    doc.head.appendChild(styleEl);
  }
  styleEl.textContent = `
    html, body {
      background-color: ${colors.bg} !important;
      background: ${colors.bg} !important;
      color: ${colors.text} !important;
    }
    body, body * {
      color: ${colors.text} !important;
      background-color: transparent !important;
    }
    a, a * {
      color: ${colors.link} !important;
    }
    img, svg, canvas, video {
      background-color: transparent !important;
    }
  `;
}

const EpubRenditionEngine: React.FC<EpubRenditionEngineProps> = ({
  binaryBuffer,
  initialCfi,
  theme,
  fontSizePercent,
  isFullscreen,
  onLocationChange,
  onTocLoaded,
  onTextSelected,
  registerJumpHandler,
  registerNavHandlers,
}) => {
  const viewerContainerRef = useRef<HTMLDivElement | null>(null);
  const renditionRef = useRef<any>(null);
  const bookInstanceRef = useRef<any>(null);
  const themeRef = useRef<ReaderThemeMode>(theme);
  themeRef.current = theme;

  // Inicializar Epub.js desde el ArrayBuffer local
  useEffect(() => {
    let isMounted = true;

    async function initEpub() {
      if (!viewerContainerRef.current) return;
      const ePubModule = await import('epubjs');
      const ePub = ePubModule.default || (ePubModule as any);

      // Limpiar contenedor previo si existía
      viewerContainerRef.current.innerHTML = '';

      const bookInstance = ePub(binaryBuffer.slice(0));
      bookInstanceRef.current = bookInstance;

      const rendition = bookInstance.renderTo(viewerContainerRef.current, {
        width: '100%',
        height: '100%',
        flow: 'paginated',
        manager: 'default',
      });
      renditionRef.current = rendition;

      // Registrar los 3 temas de lectura con selectores completos dentro del iframe de Epub.js
      (['light', 'sepia', 'dark'] as ReaderThemeMode[]).forEach((mode) => {
        const c = EPUB_THEME_STYLES[mode];
        rendition.themes.register(mode, {
          html: { background: `${c.bg} !important`, color: `${c.text} !important` },
          body: { background: `${c.bg} !important`, color: `${c.text} !important` },
          'p, div, span, li, td, th, blockquote, h1, h2, h3, h4, h5, h6': {
            color: `${c.text} !important`,
            'background-color': 'transparent !important',
          },
          a: { color: `${c.link} !important` },
        });
      });

      // Hook en cada capítulo cargado para forzar contraste sobre estilos embebidos del ePub
      rendition.hooks.content.register((contents: any) => {
        injectEpubThemeStyle(contents?.document, themeRef.current);
      });

      rendition.themes.select(themeRef.current);
      rendition.themes.fontSize(`${fontSizePercent}%`);

      // Cargar tabla de capítulos (TOC)
      const nav = await bookInstance.loaded.navigation;
      if (isMounted && nav?.toc) {
        onTocLoaded(
          nav.toc.map((item: any, idx: number) => ({
            id: item.id || String(idx),
            label: item.label?.trim() || `Capítulo ${idx + 1}`,
            href: item.href,
          }))
        );
      }

      // Mostrar en el EPUB CFI guardado o al inicio del libro
      await rendition.display(initialCfi || undefined);

      // Generar mapa de ubicaciones para calcular porcentaje exacto de lectura
      await bookInstance.ready;
      await bookInstance.locations.generate(1200);

      // Escuchar cambios de página y emitir `(cfi, progressPercent)`
      rendition.on('relocated', (location: any) => {
        if (!isMounted || !location?.start?.cfi) return;
        const cfi: string = location.start.cfi;
        const rawFraction = bookInstance.locations.percentageFromCfi(cfi);
        const percent =
          typeof rawFraction === 'number' && !isNaN(rawFraction)
            ? rawFraction * 100
            : (location.start.percentage || 0) * 100;
        onLocationChange(cfi, percent);
      });

      // Escuchar selección de texto para crear subrayados y notas con su CFI exacto
      rendition.on('selected', (cfiRange: string, contents: any) => {
        const selection = contents?.window?.getSelection?.();
        const text = selection?.toString?.().trim();
        if (text && text.length > 1) {
          rendition.annotations.highlight(cfiRange, {}, () => {});
          onTextSelected(text, cfiRange);
          selection.removeAllRanges();
        }
      });

      // Navegación con flechas dentro del iframe del ePub en escritorio
      rendition.on('keydown', (e: KeyboardEvent) => {
        if (e.key === 'ArrowRight' || e.key === 'PageDown') {
          rendition.next();
        } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
          rendition.prev();
        }
      });
    }

    initEpub().catch(console.error);

    return () => {
      isMounted = false;
      try {
        bookInstanceRef.current?.destroy?.();
      } catch {}
    };
  }, [binaryBuffer]);

  // Actualizar tema y tamaño de fuente en caliente en todas las secciones cargadas
  useEffect(() => {
    const rendition = renditionRef.current;
    if (!rendition) return;
    rendition.themes.select(theme);
    rendition.themes.fontSize(`${fontSizePercent}%`);
    try {
      const mountedContents = rendition.getContents?.() || [];
      const list = Array.isArray(mountedContents) ? mountedContents : [mountedContents];
      for (const content of list) {
        injectEpubThemeStyle(content?.document, theme);
      }
    } catch {}
  }, [theme, fontSizePercent]);

  useEffect(() => {
    registerJumpHandler((targetCfiOrHref: string) => {
      renditionRef.current?.display?.(targetCfiOrHref);
    });
  }, [registerJumpHandler]);

  useEffect(() => {
    registerNavHandlers({
      prev: () => renditionRef.current?.prev?.(),
      next: () => renditionRef.current?.next?.(),
    });
  }, [registerNavHandlers]);

  // Navegación con flechas en el documento principal (fuera del iframe)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        renditionRef.current?.next?.();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        renditionRef.current?.prev?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Redimensionar el iframe de Epub.js al entrar o salir de pantalla completa
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        renditionRef.current?.resize?.();
      } catch {}
    }, 120);
    return () => clearTimeout(timer);
  }, [isFullscreen]);

  return (
    <div
      style={{
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
      }}
    >
      <div
        ref={viewerContainerRef}
        style={{
          flex: 1,
          width: '100%',
          maxWidth: isFullscreen ? '1100px' : '900px',
          margin: '0 auto',
          height: '100%',
          overflow: 'hidden',
        }}
      />
    </div>
  );
};
