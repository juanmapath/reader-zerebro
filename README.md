# CloudReader — Lector Multiplataforma PDF & ePub (BYOC: OneDrive + Google Drive)

Aplicación completa **Web + PWA + Móvil (iOS / Android con Capacitor)** para leer, clasificar con etiquetas/colecciones, calificar (1 a 5 estrellas) y sincronizar el progreso exacto de lectura (página en PDF o coordenada `EPUB CFI` en ePub) manteniendo los archivos alojados en el **Microsoft OneDrive** o **Google Drive** del usuario.

---

## Estructura del Repositorio (Monorepo)

```text
cloud-reader-monorepo/
├── docker-compose.yml               # Levanta PostgreSQL 16 + Backend Fastify + Frontend Next.js
├── backend/
│   ├── server.ts                    # Módulo 1: API REST Fastify + Migración SQL + JWT + Sync
│   ├── package.json
│   ├── tsconfig.json
│   ├── Dockerfile
│   └── .env.example
└── frontend/
    ├── capacitor.config.ts          # Configuración nativa para Android e iOS
    ├── next.config.mjs              # Modo Static Export (SPA) compatible con Vercel y Capacitor
    ├── package.json
    ├── public/
    │   ├── manifest.json            # Manifiesto PWA instalable
    │   └── demo.html                # Demo interactiva autónoma para probar la UI sin servidor
    └── src/
        ├── lib/
        │   ├── offlineSyncEngine.ts # Módulo 2: Dexie.js + Capacitor Filesystem + SHA-256 + Cola Offline
        │   └── cloudAdapters.ts     # Módulo 3: OAuth 2.0 PKCE + Adaptadores OneDrive y Google Drive
        ├── components/
        │   ├── UnifiedBookReader.tsx           # Módulo 4: Visor PDF.js + Epub.js (Claro/Sepia/Oscuro)
        │   └── CloudReaderLibraryDashboard.tsx # Módulo 5: Estantería, filtros, tags, rating y carpetas
        └── app/
            ├── layout.tsx
            ├── page.tsx
            └── auth/callback/page.tsx          # Retorno OAuth 2.0 PKCE
```

---

## 1. Cómo probarlo en tu PC en 2 minutos (Docker Compose)

1. Descomprime este archivo `.zip` y abre una terminal en la carpeta raíz `cloud-reader-monorepo`.
2. Ejecuta:
   ```bash
   docker compose up --build
   ```
3. Abre en tu navegador:
   - **Frontend Web**: `http://localhost:3000`
   - **Demo interactiva autónoma (con libros precargados)**: `http://localhost:3000/demo.html`
   - **Healthcheck del Backend API**: `http://localhost:4000/api/health`

---

## 2. Cómo ejecutarlo sin Docker (Node.js local)

### A. Iniciar el Backend (`http://localhost:4000`)
```bash
cd backend
cp .env.example .env
# Edita DATABASE_URL en .env apuntando a tu PostgreSQL local o de Neon.tech / Supabase
npm install
npm run dev
```
*(El servidor ejecuta la migración SQL automáticamente al arrancar y crea las tablas `users`, `synced_folders`, `books`, `reading_states` y `book_annotations`).*

### B. Iniciar el Frontend (`http://localhost:3000`)
```bash
cd frontend
cp .env.example .env.local
npm install
npm run dev
```

---

## 3. Cómo obtener los Client IDs gratuitos de OneDrive y Google Drive (OAuth 2.0 PKCE)

### Microsoft OneDrive (Microsoft Entra ID / Azure Portal)
1. Ve a `https://portal.azure.com` → **Microsoft Entra ID** → **App registrations** → **New registration**.
2. En **Supported account types**, elige *"Accounts in any organizational directory and personal Microsoft accounts"*.
3. En **Redirect URI**, selecciona **Single-page application (SPA)** e ingresa:
   `http://localhost:3000/auth/callback` (y tu dominio de Vercel cuando despliegues).
4. Copia el **Application (client) ID** y pégalo en `NEXT_PUBLIC_ONEDRIVE_CLIENT_ID` dentro de `frontend/.env.local`.

### Google Drive (Google Cloud Console)
1. Ve a `https://console.cloud.google.com` → **APIs & Services** → **Library** y habilita **Google Drive API**.
2. En **Credentials** → **Create Credentials** → **OAuth client ID** (Application type: **Web application**).
3. En **Authorized redirect URIs**, agrega `http://localhost:3000/auth/callback`.
4. Copia el **Client ID** y pégalo en `NEXT_PUBLIC_GDRIVE_CLIENT_ID` dentro de `frontend/.env.local`.

---

## 4. Cómo compilar la App Móvil para Android e iOS (Capacitor)

```bash
cd frontend
npm run build
npx cap add android
npx cap add ios
npx cap sync
# Para abrir en Android Studio o Xcode:
npm run cap:android
npm run cap:ios
```
