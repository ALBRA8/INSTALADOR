/**
 * ALBRA — Fake de Prisma para tests unitarios de motores (bun test).
 *
 * Implementa SOLO la superficie que los motores bajo prueba usan contra
 * `@/lib/db` (lifecycleRun, installedProduct, configRecord, providerRecord,
 * eecNonce, eecOperationResult y tablas de limpieza). Se instala con
 * mock.module("@/lib/db") ANTES de importar el módulo bajo prueba, de modo
 * que los tests ejercitan la lógica real de los motores sin SQLite.
 *
 * NOTA DE AISLAMIENTO: bun test ejecuta todos los archivos en UN proceso, y
 * mock.module persiste entre archivos. Por eso el ESTADO es un singleton
 * compartido (todos los archivos ven los mismos mapas) y cada archivo
 * re-registra el mock antes de su import dinámico: funciona tanto si
 * bun reemplaza el módulo en re-registros como si conserva el primero.
 */
import { mock } from "bun:test";

export interface FakeDbCalls {
  installedUpsert: number;
  installedDelete: number;
  nonceCreate: number;
  nonceDeleteMany: number;
  opResultCreate: number;
}

export interface FakeDbState {
  /** Filas del registro de productos instalados (map productId → row). */
  installed: Map<string, Record<string, unknown>>;
  /** Runs persistidos (id → row) para asertar estado final vía getRun. */
  runs: Map<string, Record<string, unknown>>;
  /** Nonces registrados (nonce → expiresAt). */
  nonces: Map<string, Date>;
  /** Resultados durables de idempotencia (requestId → row). */
  opResults: Map<string, Record<string, unknown>>;
  calls: FakeDbCalls;
}

let lifecycleSeq = 0;
let singleton: { state: FakeDbState; db: Record<string, unknown> } | null = null;

function buildDb(state: FakeDbState): Record<string, unknown> {
  const { installed, runs, nonces, opResults, calls } = state;
  const noopDeleteMany = async () => ({ count: 0 });

  return {
    lifecycleRun: {
      async create({ data }: { data?: Record<string, unknown> }) {
        lifecycleSeq += 1;
        const id = `run-${lifecycleSeq}`;
        const row = { id, ...(data ?? {}) };
        runs.set(id, row);
        return row;
      },
      async update({ where, data }: { where: { id: string }; data?: Record<string, unknown> }) {
        const row = runs.get(where.id) ?? { id: where.id };
        const merged = { ...row, ...(data ?? {}) };
        runs.set(where.id, merged);
        return merged;
      },
      async findUnique({ where }: { where: { id: string } }) {
        return runs.get(where.id) ?? null;
      },
      async findMany() {
        return [...runs.values()];
      },
    },
    installedProduct: {
      async findUnique({ where }: { where: { productId?: string; id?: string } }) {
        if (where.productId !== undefined) return installed.get(where.productId) ?? null;
        if (where.id !== undefined) return installed.get(where.id) ?? null;
        return null;
      },
      async upsert({ where, create, update }: { where: { productId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) {
        calls.installedUpsert += 1;
        const key = where.productId;
        const existing = installed.get(key);
        if (existing) {
          const merged = { ...existing, ...update };
          installed.set(key, merged);
          return merged;
        }
        const row = { id: key, ...create, productId: key };
        installed.set(key, row);
        return row;
      },
      async delete({ where }: { where: { productId: string } }) {
        calls.installedDelete += 1;
        const row = installed.get(where.productId);
        installed.delete(where.productId);
        return row ?? null;
      },
      async deleteMany({ where }: { where?: { productId?: string } }) {
        let count = 0;
        for (const key of [...installed.keys()]) {
          if (!where?.productId || key === where.productId) {
            installed.delete(key);
            count += 1;
          }
        }
        return { count };
      },
    },
    configRecord: {
      async upsert({ create }: { create?: Record<string, unknown> }) {
        return { ...(create ?? {}) };
      },
      deleteMany: noopDeleteMany,
    },
    providerRecord: {
      async upsert({ create }: { create?: Record<string, unknown> }) {
        return { ...(create ?? {}) };
      },
      deleteMany: noopDeleteMany,
    },
    healthSnapshot: { deleteMany: noopDeleteMany },
    diagnosticBundleRec: { deleteMany: noopDeleteMany },
    eecNonce: {
      async deleteMany({ where }: { where?: { expiresAt?: { lte: Date } } } = {}) {
        calls.nonceDeleteMany += 1;
        // Semántica real de Prisma: purga SOLO las filas que cumplen el filtro
        const lte = where?.expiresAt?.lte;
        let count = 0;
        for (const [nonce, exp] of [...nonces.entries()]) {
          if (lte && exp.getTime() <= lte.getTime()) {
            nonces.delete(nonce);
            count += 1;
          }
        }
        return { count };
      },
      async create({ data }: { data: { nonce: string; expiresAt: Date } }) {
        calls.nonceCreate += 1;
        if (nonces.has(data.nonce)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        nonces.set(data.nonce, new Date(data.expiresAt));
        return { ...data };
      },
    },
    eecOperationResult: {
      async findUnique({ where }: { where: { requestId: string } }) {
        return opResults.get(where.requestId) ?? null;
      },
      async create({ data }: { data: Record<string, unknown> & { requestId: string } }) {
        calls.opResultCreate += 1;
        opResults.set(data.requestId, data);
        return { ...data };
      },
    },
    logRecord: {
      async create({ data }: { data?: Record<string, unknown> }) {
        return { ...(data ?? {}) };
      },
    },
  };
}

/** Registra (o re-registra) el fake de db. El estado es un singleton. */
export function installFakeDb(): FakeDbState {
  if (!singleton) {
    const state: FakeDbState = {
      installed: new Map(),
      runs: new Map(),
      nonces: new Map(),
      opResults: new Map(),
      calls: { installedUpsert: 0, installedDelete: 0, nonceCreate: 0, nonceDeleteMany: 0, opResultCreate: 0 },
    };
    singleton = { state, db: buildDb(state) };
  }
  mock.module("@/lib/db", () => ({ db: singleton!.db }));
  return singleton.state;
}
