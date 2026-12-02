'use client';

import React, { useEffect, useState } from 'react';
import { oauthManager } from '../../../lib/cloudAdapters';

export default function OAuthCallbackPage() {
  const [statusText, setStatusText] = useState<string>('Completando vinculación OAuth 2.0 + PKCE...');
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    async function processCallback() {
      try {
        const tokens = await oauthManager.handleRedirectCallback(window.location.href);
        setStatusText(
          `Cuenta de ${tokens.provider === 'onedrive' ? 'Microsoft OneDrive' : 'Google Drive'} conectada (${tokens.accountEmail || 'OK'}). Abriendo selector de carpetas...`
        );
        setTimeout(() => {
          window.location.href = `/?openPicker=${encodeURIComponent(tokens.provider)}`;
        }, 900);
      } catch (err: any) {
        setErrorText(err?.message || 'Error al procesar el retorno de autenticación OAuth.');
      }
    }
    processCallback();
  }, []);

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#F8FAFC',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '24px',
      }}
    >
      <div
        style={{
          maxWidth: '440px',
          width: '100%',
          backgroundColor: '#FFFFFF',
          border: '1px solid #E2E8F0',
          borderRadius: '16px',
          padding: '28px',
          textAlign: 'center',
        }}
      >
        {errorText ? (
          <>
            <h2 style={{ fontSize: '18px', color: '#B91C1C', margin: '0 0 8px 0' }}>
              No se pudo completar la conexión
            </h2>
            <p style={{ fontSize: '14px', color: '#64748B', marginBottom: '20px' }}>{errorText}</p>
            <a
              href="/"
              style={{
                display: 'inline-block',
                padding: '10px 18px',
                borderRadius: '8px',
                backgroundColor: '#2563EB',
                color: '#FFFFFF',
                textDecoration: 'none',
                fontWeight: 600,
                fontSize: '14px',
              }}
            >
              Volver a la biblioteca
            </a>
          </>
        ) : (
          <>
            <h2 style={{ fontSize: '18px', color: '#0F172A', margin: '0 0 8px 0' }}>
              Vinculando nube personal
            </h2>
            <p style={{ fontSize: '14px', color: '#475569', margin: 0 }}>{statusText}</p>
          </>
        )}
      </div>
    </div>
  );
}
