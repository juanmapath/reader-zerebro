/**
 * ============================================================================
 * LECTOR MULTIPLATAFORMA PDF / ePUB (BYOC: OneDrive & Google Drive)
 * Backend REST API completo — Node.js + Fastify + TypeScript + PostgreSQL + Zod
 * ============================================================================
 *
 * INSTALACIÓN RÁPIDA:
 *   npm init -y
 *   npm install fastify @fastify/cors @fastify/jwt pg zod dotenv
 *   npm install -D typescript @types/node @types/pg tsx
 *
 * VARIABLES DE ENTORNO (.env):
 *   PORT=4000
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/cloud_reader
 *   JWT_SECRET=tu_secreto_super_seguro_para_tokens_jwt
 *   CORS_ORIGIN=*
 *
 * EJECUCIÓN:
 *   npx tsx server.ts
 */

import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import crypto from 'node:crypto';

// ============================================================================
// 1. CONFIGURACIÓN Y CONEXIÓN A BASE DE DATOS (PostgreSQL)
// ============================================================================

const PORT = Number(process.env.PORT || 4000);
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/cloud_reader';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production-9f8a7b6c5d4e';

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// Declaración de tipos para extender Fastify con el usuario autenticado en JWT
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { userId: string; email: string };
    user: { userId: string; email: string };
  }
}

// ============================================================================
// 2. MIGRACIÓN AUTOMÁTICA DEL ESQUEMA SQL (Idempotente)
// ============================================================================

const INIT_SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Usuarios del lector
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  display_name VARCHAR(150),
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Carpetas vinculadas por el usuario desde Microsoft OneDrive o Google Drive
CREATE TABLE IF NOT EXISTS synced_folders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('onedrive', 'gdrive')),
  remote_folder_id VARCHAR(255) NOT NULL,
  folder_name VARCHAR(255) NOT NULL,
  folder_path TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, provider, remote_folder_id)
);

-- Catálogo de libros PDF y ePub (identificados por SHA-256 para resistir renombrados/movimientos)
CREATE TABLE IF NOT EXISTS books (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_hash VARCHAR(64) NOT NULL,
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('onedrive', 'gdrive')),
  remote_file_id VARCHAR(255) NOT NULL,
  folder_id UUID REFERENCES synced_folders(id) ON DELETE SET NULL,
  title VARCHAR(500) NOT NULL,
  author VARCHAR(255) DEFAULT 'Autor desconocido',
  format VARCHAR(10) NOT NULL CHECK (format IN ('pdf', 'epub')),
  file_size_bytes BIGINT DEFAULT 0,
  total_pages INT,
  cover_url TEXT,
  last_modified_remote TIMESTAMPTZ,
  is_deleted_remotely BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, file_hash)
);

CREATE INDEX IF NOT EXISTS idx_books_user_provider ON books(user_id, provider);
CREATE INDEX IF NOT EXISTS idx_books_remote_file_id ON books(user_id, remote_file_id);

-- Estado de lectura, progreso, calificación (1-5 estrellas), etiquetas y notas
CREATE TABLE IF NOT EXISTS reading_states (
  book_id UUID PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'reading', 'completed', 'dropped')),
  progress_percent NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (progress_percent >= 0 AND progress_percent <= 100),
  last_location TEXT NOT NULL DEFAULT '1', -- Número de página (PDF) o cadena EPUB CFI (ePub)
  rating SMALLINT CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  tags TEXT[] NOT NULL DEFAULT '{}',
  collections TEXT[] NOT NULL DEFAULT '{}',
  notes TEXT,
  last_device_id VARCHAR(100),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reading_states_user_status ON reading_states(user_id, status);
CREATE INDEX IF NOT EXISTS idx_reading_states_tags ON reading_states USING GIN(tags);
CREATE INDEX IF NOT EXISTS idx_reading_states_collections ON reading_states USING GIN(collections);

-- Marcadores, subrayados y anotaciones dentro de un PDF o ePub
CREATE TABLE IF NOT EXISTS book_annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  book_id UUID NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  location TEXT NOT NULL, -- Página en PDF o rango EPUB CFI
  highlighted_text TEXT,
  note TEXT,
  color VARCHAR(20) DEFAULT 'yellow',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Conexiones OAuth de nube por usuario (tokens cifrados AES-256-GCM para sincronizar entre dispositivos)
CREATE TABLE IF NOT EXISTS cloud_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('onedrive', 'gdrive')),
  account_email VARCHAR(255),
  account_name VARCHAR(255),
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, provider)
);
`;

async function initializeDatabase(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(INIT_SQL);
  } finally {
    client.release();
  }
}

// ============================================================================
// 3. ESQUEMAS DE VALIDACIÓN (Zod)
// ============================================================================

const CloudProviderEnum = z.enum(['onedrive', 'gdrive']);
const BookFormatEnum = z.enum(['pdf', 'epub']);
const ReadingStatusEnum = z.enum(['unread', 'reading', 'completed', 'dropped']);

const AuthRegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1).max(150).optional(),
});

const AuthLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const RegisterFolderSchema = z.object({
  provider: CloudProviderEnum,
  remoteFolderId: z.string().min(1),
  folderName: z.string().min(1),
  folderPath: z.string().optional(),
});

const CatalogBookItemSchema = z.object({
  fileHash: z.string().min(16).max(64), // SHA-256 calculado en cliente (o hash preliminar de metadatos)
  provider: CloudProviderEnum,
  remoteFileId: z.string().min(1),
  folderId: z.string().uuid().optional().nullable(),
  title: z.string().min(1).max(500),
  author: z.string().max(255).optional(),
  format: BookFormatEnum,
  fileSizeBytes: z.number().int().nonnegative().optional(),
  totalPages: z.number().int().positive().optional().nullable(),
  coverUrl: z.string().url().optional().nullable(),
  lastModifiedRemote: z.string().datetime().optional().nullable(),
});

const SyncCatalogSchema = z.object({
  folderId: z.string().uuid().optional(),
  provider: CloudProviderEnum,
  books: z.array(CatalogBookItemSchema).min(1).max(500),
  markMissingInFolderAsDeleted: z.boolean().default(false),
});

const UpdateReadingStateSchema = z.object({
  status: ReadingStatusEnum.optional(),
  progressPercent: z.number().min(0).max(100).optional(),
  lastLocation: z.string().min(1).optional(), // Ej. "42" para PDF o "epubcfi(/6/14!/4/2/10/1:0)" para ePub
  rating: z.number().int().min(1).max(5).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
  collections: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  notes: z.string().max(10000).nullable().optional(),
  deviceId: z.string().max(100).optional(),
  clientUpdatedAt: z.string().datetime(), // Timestamp ISO del cliente para resolución Last-Write-Wins
  forceOverwrite: z.boolean().default(false),
});

const BatchOfflineSyncSchema = z.object({
  updates: z.array(
    UpdateReadingStateSchema.extend({
      bookId: z.string().uuid(),
    })
  ).min(1).max(200),
});

const LibraryFilterQuerySchema = z.object({
  status: ReadingStatusEnum.optional(),
  format: BookFormatEnum.optional(),
  provider: CloudProviderEnum.optional(),
  folderId: z.string().uuid().optional(),
  tag: z.string().optional(),
  collection: z.string().optional(),
  minRating: z.coerce.number().int().min(1).max(5).optional(),
  search: z.string().optional(),
  sortBy: z.enum(['updated_at', 'title', 'rating', 'progress_percent', 'created_at']).default('updated_at'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const CreateAnnotationSchema = z.object({
  location: z.string().min(1),
  highlightedText: z.string().max(5000).optional(),
  note: z.string().max(5000).optional(),
  color: z.string().max(20).default('yellow'),
});

// ============================================================================
// 4. UTILIDADES DE AUTENTICACIÓN Y HASH DE CONTRASEÑAS (Scrypt nativo)
// ============================================================================

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derivedKey}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, key] = storedHash.split(':');
  if (!salt || !key) return false;
  const derivedBuffer = crypto.scryptSync(password, salt, 64);
  const keyBuffer = Buffer.from(key, 'hex');
  return crypto.timingSafeEqual(derivedBuffer, keyBuffer);
}

// Cifrado simétrico AES-256-GCM para almacenar tokens OAuth de nube en PostgreSQL
function getTokenEncryptionKey(): Buffer {
  const rawKey = process.env.TOKEN_ENCRYPTION_KEY || JWT_SECRET;
  return crypto.createHash('sha256').update(rawKey).digest();
}

function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getTokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecret(encoded: string): string {
  const [ivB64, tagB64, dataB64] = encoded.split(':');
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Formato de token cifrado inválido');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getTokenEncryptionKey(),
    Buffer.from(ivB64, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// ============================================================================
// 5. CONSTRUCCIÓN DEL SERVIDOR FASTIFY Y RUTAS REST API
// ============================================================================

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
  });

  // Habilitar CORS para Next.js Web y Capacitor (capacitor://localhost, http://localhost)
  await app.register(cors, {
    origin: process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
      : true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  });

  // Habilitar autenticación JWT
  await app.register(jwt, {
    secret: JWT_SECRET,
    sign: { expiresIn: '30d' },
  });

  // Hook de autenticación para proteger rutas privadas
  async function authenticate(request: FastifyRequest, reply: FastifyReply) {
    try {
      await request.jwtVerify();
    } catch (err) {
      return reply.status(401).send({
        error: 'UNAUTHORIZED',
        message: 'Token JWT inválido o expirado.',
      });
    }
  }

  // Manejo global de errores de validación Zod y base de datos
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        details: error.flatten().fieldErrors,
      });
    }
    app.log.error(error);
    return reply.status(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Ocurrió un error interno en el servidor.',
    });
  });

  // --------------------------------------------------------------------------
  // RUTA DE SALUD (Healthcheck)
  // --------------------------------------------------------------------------
  app.get('/api/health', async () => {
    const dbCheck = await pool.query('SELECT NOW() as now');
    return {
      status: 'ok',
      service: 'cloud-reader-api',
      dbTime: dbCheck.rows[0].now,
    };
  });

  // --------------------------------------------------------------------------
  // MÓDULO 1: AUTENTICACIÓN DE USUARIOS (/api/auth/*)
  // --------------------------------------------------------------------------
  app.post('/api/auth/register', async (request, reply) => {
    const body = AuthRegisterSchema.parse(request.body);
    const passwordHash = hashPassword(body.password);

    try {
      const result = await pool.query(
        `INSERT INTO users (email, display_name, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id, email, display_name, created_at`,
        [body.email.toLowerCase().trim(), body.displayName || null, passwordHash]
      );
      const user = result.rows[0];
      const token = app.jwt.sign({ userId: user.id, email: user.email });

      return reply.status(201).send({ user, token });
    } catch (err: any) {
      if (err.code === '23505') {
        return reply.status(409).send({
          error: 'EMAIL_ALREADY_EXISTS',
          message: 'Ya existe una cuenta registrada con este correo.',
        });
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const body = AuthLoginSchema.parse(request.body);
    const result = await pool.query(
      `SELECT id, email, display_name, password_hash FROM users WHERE email = $1`,
      [body.email.toLowerCase().trim()]
    );

    const user = result.rows[0];
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      return reply.status(401).send({
        error: 'INVALID_CREDENTIALS',
        message: 'Correo o contraseña incorrectos.',
      });
    }

    const token = app.jwt.sign({ userId: user.id, email: user.email });
    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
      },
      token,
    };
  });

  // --------------------------------------------------------------------------
  // MÓDULO 2: CARPETAS VINCULADAS DE ONEDRIVE Y GOOGLE DRIVE (/api/folders/*)
  // --------------------------------------------------------------------------
  app.get('/api/folders', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const result = await pool.query(
      `SELECT f.*,
              COUNT(b.id) FILTER (WHERE b.is_deleted_remotely = FALSE) AS book_count
       FROM synced_folders f
       LEFT JOIN books b ON b.folder_id = f.id
       WHERE f.user_id = $1
       GROUP BY f.id
       ORDER BY f.last_synced_at DESC`,
      [userId]
    );
    return { folders: result.rows };
  });

  app.post('/api/folders', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const body = RegisterFolderSchema.parse(request.body);

    const result = await pool.query(
      `INSERT INTO synced_folders (user_id, provider, remote_folder_id, folder_name, folder_path, last_synced_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_id, provider, remote_folder_id)
       DO UPDATE SET
         folder_name = EXCLUDED.folder_name,
         folder_path = COALESCE(EXCLUDED.folder_path, synced_folders.folder_path),
         last_synced_at = NOW()
       RETURNING *`,
      [userId, body.provider, body.remoteFolderId, body.folderName, body.folderPath || null]
    );

    return reply.status(201).send({ folder: result.rows[0] });
  });

  app.delete('/api/folders/:folderId', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const { folderId } = z.object({ folderId: z.string().uuid() }).parse(request.params);

    const res = await pool.query(
      `DELETE FROM synced_folders WHERE id = $1 AND user_id = $2 RETURNING id`,
      [folderId, userId]
    );
    if (res.rowCount === 0) {
      return reply.status(404).send({ error: 'FOLDER_NOT_FOUND' });
    }
    return { deleted: true, folderId };
  });

  // --------------------------------------------------------------------------
  // MÓDULO 3: SINCRONIZACIÓN DE CATÁLOGO DESDE ONEDRIVE / GDRIVE
  // --------------------------------------------------------------------------
  /**
   * POST /api/books/sync-catalog
   * Recibe la lista de archivos PDF/ePub escaneados por el cliente en OneDrive o Google Drive.
   * Si un libro fue movido de carpeta o renombrado pero conserva su file_hash (SHA-256),
   * actualiza su remote_file_id y folder_id sin perder su progreso de lectura, rating ni tags.
   */
  app.post('/api/books/sync-catalog', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const payload = SyncCatalogSchema.parse(request.body);

    const client: PoolClient = await pool.connect();
    try {
      await client.query('BEGIN');

      const syncedBooks: any[] = [];
      const seenHashes: string[] = [];

      for (const item of payload.books) {
        seenHashes.push(item.fileHash);

        // 1. Upsert del libro por (user_id, file_hash)
        const bookRes = await client.query(
          `INSERT INTO books (
             user_id, file_hash, provider, remote_file_id, folder_id,
             title, author, format, file_size_bytes, total_pages,
             cover_url, last_modified_remote, is_deleted_remotely, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'Autor desconocido'), $8, COALESCE($9, 0), $10, $11, $12, FALSE, NOW())
           ON CONFLICT (user_id, file_hash)
           DO UPDATE SET
             provider = EXCLUDED.provider,
             remote_file_id = EXCLUDED.remote_file_id,
             folder_id = COALESCE(EXCLUDED.folder_id, books.folder_id),
             title = EXCLUDED.title,
             author = COALESCE(EXCLUDED.author, books.author),
             file_size_bytes = COALESCE(EXCLUDED.file_size_bytes, books.file_size_bytes),
             total_pages = COALESCE(EXCLUDED.total_pages, books.total_pages),
             cover_url = COALESCE(EXCLUDED.cover_url, books.cover_url),
             last_modified_remote = COALESCE(EXCLUDED.last_modified_remote, books.last_modified_remote),
             is_deleted_remotely = FALSE,
             updated_at = NOW()
           RETURNING *`,
          [
            userId,
            item.fileHash,
            item.provider,
            item.remoteFileId,
            item.folderId || payload.folderId || null,
            item.title,
            item.author || null,
            item.format,
            item.fileSizeBytes ?? 0,
            item.totalPages ?? null,
            item.coverUrl ?? null,
            item.lastModifiedRemote ?? null,
          ]
        );

        const book = bookRes.rows[0];

        // 2. Garantizar que exista su fila inicial en reading_states
        const stateRes = await client.query(
          `INSERT INTO reading_states (book_id, user_id, status, progress_percent, last_location)
           VALUES ($1, $2, 'unread', 0.00, '1')
           ON CONFLICT (book_id) DO UPDATE SET book_id = reading_states.book_id
           RETURNING *`,
          [book.id, userId]
        );

        syncedBooks.push({
          ...book,
          readingState: stateRes.rows[0],
        });
      }

      // 3. Opcional: si el cliente escaneó una carpeta completa, marcar los ausentes como eliminados en nube
      if (payload.markMissingInFolderAsDeleted && payload.folderId) {
        await client.query(
          `UPDATE books
           SET is_deleted_remotely = TRUE, updated_at = NOW()
           WHERE user_id = $1 AND folder_id = $2 AND NOT (file_hash = ANY($3::varchar[]))`,
          [userId, payload.folderId, seenHashes]
        );

        await client.query(
          `UPDATE synced_folders SET last_synced_at = NOW() WHERE id = $1 AND user_id = $2`,
          [payload.folderId, userId]
        );
      }

      await client.query('COMMIT');
      return {
        syncedCount: syncedBooks.length,
        books: syncedBooks,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // --------------------------------------------------------------------------
  // MÓDULO 4: CONSULTA Y CLASIFICACIÓN DE BIBLIOTECA (/api/library)
  // --------------------------------------------------------------------------
  /**
   * GET /api/library
   * Filtra por estado (unread, reading, completed, dropped), formato (pdf, epub),
   * nube (onedrive, gdrive), etiqueta, colección, calificación mínima y búsqueda por texto.
   */
  app.get('/api/library', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const query = LibraryFilterQuerySchema.parse(request.query);

    const conditions: string[] = ['b.user_id = $1', 'b.is_deleted_remotely = FALSE'];
    const values: any[] = [userId];
    let idx = 2;

    if (query.status) {
      conditions.push(`rs.status = $${idx++}`);
      values.push(query.status);
    }
    if (query.format) {
      conditions.push(`b.format = $${idx++}`);
      values.push(query.format);
    }
    if (query.provider) {
      conditions.push(`b.provider = $${idx++}`);
      values.push(query.provider);
    }
    if (query.folderId) {
      conditions.push(`b.folder_id = $${idx++}`);
      values.push(query.folderId);
    }
    if (query.tag) {
      conditions.push(`$${idx++} = ANY(rs.tags)`);
      values.push(query.tag);
    }
    if (query.collection) {
      conditions.push(`$${idx++} = ANY(rs.collections)`);
      values.push(query.collection);
    }
    if (query.minRating) {
      conditions.push(`rs.rating >= $${idx++}`);
      values.push(query.minRating);
    }
    if (query.search) {
      conditions.push(`(b.title ILIKE $${idx} OR b.author ILIKE $${idx} OR rs.notes ILIKE $${idx})`);
      values.push(`%${query.search}%`);
      idx++;
    }

    const sortColumnMap: Record<string, string> = {
      updated_at: 'rs.updated_at',
      title: 'b.title',
      rating: 'rs.rating',
      progress_percent: 'rs.progress_percent',
      created_at: 'b.created_at',
    };
    const sortCol = sortColumnMap[query.sortBy] || 'rs.updated_at';
    const sortDir = query.sortOrder === 'asc' ? 'ASC' : 'DESC';

    const sql = `
      SELECT
        b.id,
        b.file_hash AS "fileHash",
        b.provider,
        b.remote_file_id AS "remoteFileId",
        b.folder_id AS "folderId",
        b.title,
        b.author,
        b.format,
        b.file_size_bytes AS "fileSizeBytes",
        b.total_pages AS "totalPages",
        b.cover_url AS "coverUrl",
        rs.status,
        rs.progress_percent AS "progressPercent",
        rs.last_location AS "lastLocation",
        rs.rating,
        rs.tags,
        rs.collections,
        rs.notes,
        rs.last_device_id AS "lastDeviceId",
        rs.updated_at AS "updatedAt"
      FROM books b
      INNER JOIN reading_states rs ON rs.book_id = b.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${sortCol} ${sortDir} NULLS LAST
      LIMIT $${idx++} OFFSET $${idx++}
    `;

    values.push(query.limit, query.offset);
    const result = await pool.query(sql, values);

    return {
      count: result.rows.length,
      limit: query.limit,
      offset: query.offset,
      items: result.rows,
    };
  });

  /**
   * GET /api/tags
   * Devuelve todas las etiquetas, colecciones y conteos por estado del usuario
   * para poblar la barra lateral de filtros en Web y Móvil.
   */
  app.get('/api/tags', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;

    const [tagsRes, collectionsRes, statsRes] = await Promise.all([
      pool.query(
        `SELECT tag, COUNT(*)::int AS count
         FROM reading_states, UNNEST(tags) AS tag
         WHERE user_id = $1
         GROUP BY tag
         ORDER BY count DESC, tag ASC`,
        [userId]
      ),
      pool.query(
        `SELECT collection, COUNT(*)::int AS count
         FROM reading_states, UNNEST(collections) AS collection
         WHERE user_id = $1
         GROUP BY collection
         ORDER BY count DESC, collection ASC`,
        [userId]
      ),
      pool.query(
        `SELECT status, COUNT(*)::int AS count
         FROM reading_states
         WHERE user_id = $1
         GROUP BY status`,
        [userId]
      ),
    ]);

    return {
      tags: tagsRes.rows,
      collections: collectionsRes.rows,
      statusCounts: statsRes.rows,
    };
  });

  // --------------------------------------------------------------------------
  // MÓDULO 5: SINCRONIZACIÓN DE ESTADO DE LECTURA, RATING Y ETIQUETAS
  // --------------------------------------------------------------------------
  /**
   * PATCH /api/books/:bookId/state
   * Actualiza página/CFI, porcentaje, estado, calificación (1-5) y etiquetas.
   * Implementa protección contra sobrescritura accidental entre móvil y web:
   * si el servidor tiene un estado más reciente que clientUpdatedAt y forceOverwrite=false,
   * devuelve HTTP 409 con el estado más reciente del servidor para que el lector
   * ofrezca saltar a la página más reciente.
   */
  app.patch('/api/books/:bookId/state', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const { bookId } = z.object({ bookId: z.string().uuid() }).parse(request.params);
    const body = UpdateReadingStateSchema.parse(request.body);

    const existingRes = await pool.query(
      `SELECT * FROM reading_states WHERE book_id = $1 AND user_id = $2`,
      [bookId, userId]
    );

    if (existingRes.rowCount === 0) {
      return reply.status(404).send({
        error: 'BOOK_NOT_FOUND',
        message: 'El libro no existe en tu biblioteca.',
      });
    }

    const current = existingRes.rows[0];
    const serverTime = new Date(current.updated_at).getTime();
    const clientTime = new Date(body.clientUpdatedAt).getTime();

    // Si otro dispositivo guardó una página más reciente y el cliente no forzó sobrescritura
    if (!body.forceOverwrite && clientTime < serverTime) {
      return reply.status(409).send({
        error: 'NEWER_STATE_ON_SERVER',
        message: 'Existe un progreso de lectura más reciente guardado desde otro dispositivo.',
        serverState: {
          bookId: current.book_id,
          status: current.status,
          progressPercent: Number(current.progress_percent),
          lastLocation: current.last_location,
          rating: current.rating,
          tags: current.tags,
          collections: current.collections,
          notes: current.notes,
          lastDeviceId: current.last_device_id,
          updatedAt: current.updated_at,
        },
      });
    }

    // Auto-transición de estado si el porcentaje llega a 100% o avanza desde 0%
    let nextStatus = body.status ?? current.status;
    if (body.progressPercent !== undefined && body.status === undefined) {
      if (body.progressPercent >= 100) {
        nextStatus = 'completed';
      } else if (body.progressPercent > 0 && current.status === 'unread') {
        nextStatus = 'reading';
      }
    }

    const updateRes = await pool.query(
      `UPDATE reading_states
       SET
         status = $1,
         progress_percent = $2,
         last_location = $3,
         rating = $4,
         tags = $5,
         collections = $6,
         notes = $7,
         last_device_id = $8,
         updated_at = $9
       WHERE book_id = $10 AND user_id = $11
       RETURNING
         book_id AS "bookId",
         status,
         progress_percent AS "progressPercent",
         last_location AS "lastLocation",
         rating,
         tags,
         collections,
         notes,
         last_device_id AS "lastDeviceId",
         updated_at AS "updatedAt"`,
      [
        nextStatus,
        body.progressPercent ?? current.progress_percent,
        body.lastLocation ?? current.last_location,
        body.rating !== undefined ? body.rating : current.rating,
        body.tags ?? current.tags,
        body.collections ?? current.collections,
        body.notes !== undefined ? body.notes : current.notes,
        body.deviceId ?? current.last_device_id,
        new Date(Math.max(clientTime, Date.now())).toISOString(),
        bookId,
        userId,
      ]
    );

    return { state: updateRes.rows[0] };
  });

  /**
   * POST /api/books/sync-offline-queue
   * Sincroniza en lote múltiples cambios acumulados en Dexie.js / Capacitor
   * mientras el usuario leía sin conexión a internet (Last-Write-Wins por libro).
   */
  app.post('/api/books/sync-offline-queue', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const { updates } = BatchOfflineSyncSchema.parse(request.body);

    const client = await pool.connect();
    const applied: string[] = [];
    const skippedByNewerServerState: any[] = [];

    try {
      await client.query('BEGIN');

      for (const item of updates) {
        const res = await client.query(
          `SELECT * FROM reading_states WHERE book_id = $1 AND user_id = $2 FOR UPDATE`,
          [item.bookId, userId]
        );
        if (res.rowCount === 0) continue;

        const current = res.rows[0];
        const serverTime = new Date(current.updated_at).getTime();
        const clientTime = new Date(item.clientUpdatedAt).getTime();

        if (!item.forceOverwrite && clientTime < serverTime) {
          skippedByNewerServerState.push({
            bookId: item.bookId,
            serverUpdatedAt: current.updated_at,
            serverLastLocation: current.last_location,
            serverProgressPercent: Number(current.progress_percent),
          });
          continue;
        }

        await client.query(
          `UPDATE reading_states
           SET
             status = COALESCE($1, status),
             progress_percent = COALESCE($2, progress_percent),
             last_location = COALESCE($3, last_location),
             rating = CASE WHEN $4::boolean THEN $5 ELSE rating END,
             tags = COALESCE($6, tags),
             collections = COALESCE($7, collections),
             notes = CASE WHEN $8::boolean THEN $9 ELSE notes END,
             last_device_id = COALESCE($10, last_device_id),
             updated_at = $11
           WHERE book_id = $12 AND user_id = $13`,
          [
            item.status ?? null,
            item.progressPercent ?? null,
            item.lastLocation ?? null,
            item.rating !== undefined,
            item.rating ?? null,
            item.tags ?? null,
            item.collections ?? null,
            item.notes !== undefined,
            item.notes ?? null,
            item.deviceId ?? null,
            new Date(clientTime).toISOString(),
            item.bookId,
            userId,
          ]
        );

        applied.push(item.bookId);
      }

      await client.query('COMMIT');
      return {
        appliedCount: applied.length,
        appliedBookIds: applied,
        conflicts: skippedByNewerServerState,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // --------------------------------------------------------------------------
  // MÓDULO 6: MARCADORES Y SUBRAYADOS DENTRO DEL LIBRO (/api/books/:bookId/annotations)
  // --------------------------------------------------------------------------
  app.get('/api/books/:bookId/annotations', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const { bookId } = z.object({ bookId: z.string().uuid() }).parse(request.params);

    const res = await pool.query(
      `SELECT id, location, highlighted_text AS "highlightedText", note, color, created_at AS "createdAt"
       FROM book_annotations
       WHERE book_id = $1 AND user_id = $2
       ORDER BY created_at ASC`,
      [bookId, userId]
    );
    return { annotations: res.rows };
  });

  app.post('/api/books/:bookId/annotations', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const { bookId } = z.object({ bookId: z.string().uuid() }).parse(request.params);
    const body = CreateAnnotationSchema.parse(request.body);

    const res = await pool.query(
      `INSERT INTO book_annotations (book_id, user_id, location, highlighted_text, note, color)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, location, highlighted_text AS "highlightedText", note, color, created_at AS "createdAt"`,
      [bookId, userId, body.location, body.highlightedText || null, body.note || null, body.color]
    );
    return reply.status(201).send({ annotation: res.rows[0] });
  });

  app.delete('/api/annotations/:annotationId', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const { annotationId } = z.object({ annotationId: z.string().uuid() }).parse(request.params);

    const res = await pool.query(
      `DELETE FROM book_annotations WHERE id = $1 AND user_id = $2 RETURNING id`,
      [annotationId, userId]
    );
    if (res.rowCount === 0) {
      return reply.status(404).send({ error: 'ANNOTATION_NOT_FOUND' });
    }
    return { deleted: true, annotationId };
  });

  // --------------------------------------------------------------------------
  // MÓDULO 7: PROXY OAUTH 2.0 PARA GOOGLE DRIVE (/api/oauth/gdrive/token)
  // Google exige client_secret para clientes Web incluso usando PKCE.
  // Este endpoint mantiene GDRIVE_CLIENT_SECRET seguro en el backend.
  // --------------------------------------------------------------------------
  const GDriveTokenExchangeSchema = z.discriminatedUnion('grant_type', [
    z.object({
      grant_type: z.literal('authorization_code'),
      code: z.string().min(1),
      redirect_uri: z.string().url(),
      code_verifier: z.string().min(1),
      client_id: z.string().min(1).optional(),
    }),
    z.object({
      grant_type: z.literal('refresh_token'),
      refresh_token: z.string().min(1),
      client_id: z.string().min(1).optional(),
    }),
  ]);

  app.post('/api/oauth/gdrive/token', { preHandler: [authenticate] }, async (request, reply) => {
    const body = GDriveTokenExchangeSchema.parse(request.body);
    const clientId = process.env.GDRIVE_CLIENT_ID || body.client_id;
    const clientSecret = process.env.GDRIVE_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      return reply.status(500).send({
        error: 'GDRIVE_OAUTH_NOT_CONFIGURED',
        message: 'Faltan GDRIVE_CLIENT_ID o GDRIVE_CLIENT_SECRET en el backend.',
      });
    }

    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: body.grant_type,
    });

    if (body.grant_type === 'authorization_code') {
      params.set('code', body.code);
      params.set('redirect_uri', body.redirect_uri);
      params.set('code_verifier', body.code_verifier);
    } else {
      params.set('refresh_token', body.refresh_token);
    }

    const googleRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const text = await googleRes.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text };
    }

    if (!googleRes.ok) {
      app.log.warn({ status: googleRes.status, payload }, 'Google OAuth token exchange failed');
      return reply.status(googleRes.status).send(payload);
    }

    return reply.status(200).send(payload);
  });

  // --------------------------------------------------------------------------
  // MÓDULO 8: CONEXIONES DE NUBE SINCRONIZADAS ENTRE DISPOSITIVOS (/api/oauth/connections)
  // Permite vincular Google Drive / OneDrive una sola vez (ej. en PC) y abrir
  // los libros automáticamente desde el celular u otro navegador sin re-vincular.
  // --------------------------------------------------------------------------
  const SaveCloudConnectionSchema = z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional().nullable(),
    expiresAt: z.number().int().positive(),
    accountEmail: z.string().max(255).optional().nullable(),
    accountName: z.string().max(255).optional().nullable(),
  });

  app.get('/api/oauth/connections', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const res = await pool.query(
      `SELECT provider, account_email AS "accountEmail", account_name AS "accountName",
              expires_at AS "expiresAt",
              (refresh_token_enc IS NOT NULL) AS "hasRefreshToken",
              updated_at AS "updatedAt"
       FROM cloud_connections
       WHERE user_id = $1`,
      [userId]
    );
    return { connections: res.rows };
  });

  app.put('/api/oauth/connections/:provider', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const { provider } = z.object({ provider: CloudProviderEnum }).parse(request.params);
    const body = SaveCloudConnectionSchema.parse(request.body);

    const accessEnc = encryptSecret(body.accessToken);
    const refreshEnc = body.refreshToken ? encryptSecret(body.refreshToken) : null;
    const expiresAtIso = new Date(body.expiresAt).toISOString();

    await pool.query(
      `INSERT INTO cloud_connections (
         user_id, provider, account_email, account_name,
         access_token_enc, refresh_token_enc, expires_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (user_id, provider)
       DO UPDATE SET
         account_email = COALESCE(EXCLUDED.account_email, cloud_connections.account_email),
         account_name = COALESCE(EXCLUDED.account_name, cloud_connections.account_name),
         access_token_enc = EXCLUDED.access_token_enc,
         refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, cloud_connections.refresh_token_enc),
         expires_at = EXCLUDED.expires_at,
         updated_at = NOW()`,
      [
        userId,
        provider,
        body.accountEmail || null,
        body.accountName || null,
        accessEnc,
        refreshEnc,
        expiresAtIso,
      ]
    );

    return { saved: true, provider };
  });

  app.post('/api/oauth/connections/:provider/token', { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const { provider } = z.object({ provider: CloudProviderEnum }).parse(request.params);
    const body = z
      .object({ clientId: z.string().min(1).optional() })
      .optional()
      .parse(request.body || {});

    const res = await pool.query(
      `SELECT access_token_enc, refresh_token_enc, expires_at, account_email, account_name
       FROM cloud_connections
       WHERE user_id = $1 AND provider = $2`,
      [userId, provider]
    );

    if (res.rowCount === 0) {
      return reply.status(404).send({
        error: 'CLOUD_NOT_CONNECTED',
        message: `La cuenta de ${provider === 'onedrive' ? 'OneDrive' : 'Google Drive'} no está vinculada a tu usuario.`,
      });
    }

    const row = res.rows[0];
    const expiresAtMs = new Date(row.expires_at).getTime();

    // Si el access_token guardado aún es válido (con margen de 60s), devolverlo directo
    if (expiresAtMs > Date.now() + 60_000) {
      const accessToken = decryptSecret(row.access_token_enc);
      return {
        provider,
        accessToken,
        expiresAt: expiresAtMs,
        accountEmail: row.account_email || undefined,
        accountName: row.account_name || undefined,
      };
    }

    // Si expiró, renovarlo automáticamente con el refresh_token cifrado
    if (!row.refresh_token_enc) {
      return reply.status(401).send({
        error: 'CLOUD_TOKEN_EXPIRED',
        message: `La sesión de ${provider === 'onedrive' ? 'OneDrive' : 'Google Drive'} expiró. Vuelve a vincular tu cuenta.`,
      });
    }

    const refreshToken = decryptSecret(row.refresh_token_enc);
    const tokenEndpoint =
      provider === 'onedrive'
        ? 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
        : 'https://oauth2.googleapis.com/token';

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    if (provider === 'gdrive') {
      const clientId = process.env.GDRIVE_CLIENT_ID || body?.clientId;
      const clientSecret = process.env.GDRIVE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        return reply.status(500).send({
          error: 'GDRIVE_OAUTH_NOT_CONFIGURED',
          message: 'Faltan GDRIVE_CLIENT_ID o GDRIVE_CLIENT_SECRET en el backend.',
        });
      }
      params.set('client_id', clientId);
      params.set('client_secret', clientSecret);
    } else {
      const clientId = process.env.ONEDRIVE_CLIENT_ID || body?.clientId;
      if (!clientId) {
        return reply.status(500).send({
          error: 'ONEDRIVE_OAUTH_NOT_CONFIGURED',
          message: 'Falta ONEDRIVE_CLIENT_ID para renovar el token de OneDrive.',
        });
      }
      params.set('client_id', clientId);
    }

    const refreshRes = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!refreshRes.ok) {
      const errText = await refreshRes.text();
      app.log.warn({ provider, status: refreshRes.status, errText }, 'Cloud token refresh failed');
      return reply.status(401).send({
        error: 'CLOUD_REFRESH_FAILED',
        message: `No se pudo renovar el acceso de ${provider === 'onedrive' ? 'OneDrive' : 'Google Drive'}. Vuelve a vincular tu cuenta.`,
      });
    }

    const tokenData = (await refreshRes.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    const newExpiresAtMs = Date.now() + Number(tokenData.expires_in || 3600) * 1000 - 60_000;
    const newAccessEnc = encryptSecret(tokenData.access_token);
    const newRefreshEnc = tokenData.refresh_token ? encryptSecret(tokenData.refresh_token) : null;

    await pool.query(
      `UPDATE cloud_connections
       SET access_token_enc = $1,
           refresh_token_enc = COALESCE($2, refresh_token_enc),
           expires_at = $3,
           updated_at = NOW()
       WHERE user_id = $4 AND provider = $5`,
      [newAccessEnc, newRefreshEnc, new Date(newExpiresAtMs).toISOString(), userId, provider]
    );

    return {
      provider,
      accessToken: tokenData.access_token,
      expiresAt: newExpiresAtMs,
      accountEmail: row.account_email || undefined,
      accountName: row.account_name || undefined,
    };
  });

  app.delete('/api/oauth/connections/:provider', { preHandler: [authenticate] }, async (request) => {
    const { userId } = request.user;
    const { provider } = z.object({ provider: CloudProviderEnum }).parse(request.params);
    await pool.query(
      `DELETE FROM cloud_connections WHERE user_id = $1 AND provider = $2`,
      [userId, provider]
    );
    return { disconnected: true, provider };
  });

  return app;
}

// ============================================================================
// 6. ARRANQUE DEL SERVIDOR
// ============================================================================

async function start() {
  try {
    await initializeDatabase();
    const app = await buildServer();
    await app.listen({ port: PORT, host: '0.0.0.0' });
    app.log.info(`Servidor REST API del lector PDF/ePub escuchando en http://0.0.0.0:${PORT}`);
  } catch (err) {
    console.error('Error fatal al iniciar el servidor:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  start();
}
