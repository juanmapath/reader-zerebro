import React from 'react';
import type { Metadata, Viewport } from 'next';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export const metadata: Metadata = {
  title: 'CloudReader — Lector PDF & ePub (OneDrive / Google Drive)',
  description: 'Lector multiplataforma Web y Móvil con almacenamiento BYOC en OneDrive y Google Drive, caché offline y sincronización de progreso.',
  manifest: '/manifest.json',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="es">
      <body style={{ margin: 0, padding: 0 }}>{children}</body>
    </html>
  );
}
