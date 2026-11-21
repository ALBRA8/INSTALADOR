/**
 * ALBRA — Tests del Uninstall Engine (core/uninstaller.ts).
 *
 * Ejecutan runUninstall REAL (PRECHECK → BACKUP → STOP → REMOVE_APPLICATION →
 * REMOVE_SERVICES → REMOVE_CONFIGURATION → CLEAN → VALIDATE) contra el fake
 * de Prisma y un ALBRA_HOME temporal, cubriendo los tres modos de datos
 * (KEEP / EXPORT / DELETE) y el caso fail-closed PRODUCT_NOT_INSTALLED.
 *
 * Las aserciones se apoyan en EFECTOS OBSERVABLES (archivos y registro en el
 * fake durable) y no en contadores, para ser inmunes al orden de mock.module
 * entre archivos del mismo proceso de bun test.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { installFakeDb, type FakeDbState } from "./testing/fake-db";

// ALBRA_HOME REAL y aislado antes de importar módulos de albra (si env.ts ya
// fue cargado por otro test file del mismo proceso, PATHS ya apunta a un tmp
// aislado distinto: los tests usan un productId propio que no colisiona).
const albraHome = await fsp.mkdtemp(path.join(os.tmpdir(), "albra-uninstaller-test-"));
process.env.ALBRA_HOME = albraHome;

const state: FakeDbState = installFakeDb();

mock.module("@/lib/albra/core/runtime", () => ({
  stopProductCore: async () => ({ ok: true }),
  startProductCore: async () => ({ ok: true, pid: 1, port: 4100 }),
  startProduct: async () => ({ ok: true }),
  stopProduct: async () => ({ ok: true }),
  restartProduct: async () => ({ ok: true }),
  isRunning: async () => false,
  getRuntimeEvidence: async () => ({ osState: "PROCESS" }),
}));
mock.module("@/lib/albra/core/backup", () => ({
  createBackup: async () => ({ id: "backup-uninstall-1" }),
  listBackups: async () => [],
  restoreBackup: async () => ({ ok: true }),
  latestBackup: async () => null,
  deleteBackupsFor: async () => ({}),
}));
mock.module("@/lib/albra/core/secrets", () => ({
  encryptSecret: (plain: string) => plain,
  decryptSecret: () => null,
  putSecret: async () => ({}),
  getSecret: async () => null,
  listSecrets: async () => [],
  deleteSecretsFor: async () => 3,
  redactValue: (value: unknown) => value,
  REDACTION_PLACEHOLDER: "[REDACTED]",
}));
mock.module("@/lib/albra/products/data", () => ({
  // SUPERSET de products/data real (bun test comparte registro de módulos)
  seedProductData: async () => 0,
  exportProductData: async () => ({ rows: [{ id: 1, nombre: "registro" }] }),
  importProductData: async () => ({ imported: 0 }),
  clearProductData: async () => ({}),
  getProductMeta: async () => null,
  setProductMeta: async () => ({}),
}));
mock.module("@/lib/albra/core/audit", () => ({ audit: async () => ({}) }));
mock.module("@/lib/albra/core/logger", () => ({ log: async () => ({}) }));
mock.module("@/lib/albra/core/registry", () => ({
  getContainerDeployment: async () => null,
  listContainerDeployments: async () => [],
  registerContainerDeployment: async () => ({}),
  updateContainerDeploymentState: async () => ({}),
  getInstalled: async () => state.installed.get("uninstall-target") ?? null,
  requireInstalled: async () => state.installed.get("uninstall-target") ?? ({} as Record<string, unknown>),
  listInstalled: async () => [...state.installed.values()],
  setState: async () => ({}),
  isLocked: () => false,
  withLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));

const { runUninstall } = await import("./uninstaller");
const { awaitRun, getRun } = await import("./runs");
const env = await import("@/lib/albra/env");

const PRODUCT = "uninstall-target";

function seedInstalled(): void {
  state.installed.set(PRODUCT, {
    productId: PRODUCT,
    displayName: "Producto de desinstalación",
    version: "1.0.0",
    state: "RUNNING",
    health: "HEALTHY",
    pid: 999,
    port: 4100,
  });
}

function seedDataDir(): void {
  const dataDir = env.productDataDir(PRODUCT);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "datos.db"), "contenido", "utf-8");
}

beforeEach(() => {
  state.installed.clear();
  state.runs.clear();
  state.calls.installedUpsert = 0;
  state.calls.installedDelete = 0;
  seedInstalled();
});

describe("runUninstall — modo KEEP", () => {
  test("desinstala servicio y registro, CONSERVA los datos para reinstalación", async () => {
    seedDataDir();
    const delBefore = state.calls.installedDelete;
    const { runId } = await runUninstall(PRODUCT, "KEEP", 0);
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("SUCCESS");

    // Los 8 pasos en SUCCESS, en orden declarado
    const steps = (row?.steps ?? []) as Array<{ step: string; status: string }>;
    const expected = ["PRECHECK", "BACKUP", "STOP", "REMOVE_APPLICATION", "REMOVE_SERVICES", "REMOVE_CONFIGURATION", "CLEAN", "VALIDATE"];
    expect(steps.map(s => s.step)).toEqual(expected);
    for (const s of steps) expect(s.status).toBe("SUCCESS");

    // Registro eliminado de forma durable
    expect(state.calls.installedDelete).toBe(delBefore + 1);
    expect(state.installed.has(PRODUCT)).toBe(false);

    // Datos CONSERVADOS: el directorio de datos sigue en disco
    expect(fs.existsSync(env.productDataDir(PRODUCT))).toBe(true);
  });
});

describe("runUninstall — modo EXPORT", () => {
  test("exporta snapshot a PATHS.exports, borra datos y deja la exportación legible", async () => {
    seedDataDir();
    const { runId } = await runUninstall(PRODUCT, "EXPORT", 0);
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("SUCCESS");

    const result = row?.result as { dataMode?: string; exportPath?: string } | undefined;
    expect(result?.dataMode).toBe("EXPORT");
    expect(String(result?.exportPath)).toContain(env.PATHS.exports);

    // La exportación existe y es JSON legible con el snapshot
    const exported = JSON.parse(fs.readFileSync(String(result?.exportPath), "utf-8")) as {
      productId: string;
      snapshot: { rows: Array<{ id: number }> };
    };
    expect(exported.productId).toBe(PRODUCT);
    expect(exported.snapshot.rows.length).toBe(1);

    // Datos eliminados tras exportar
    expect(fs.existsSync(env.productDataDir(PRODUCT))).toBe(false);
    expect(state.installed.has(PRODUCT)).toBe(false);
  });
});

describe("runUninstall — modo DELETE", () => {
  test("elimina datos permanentemente y limpia el registro", async () => {
    seedDataDir();
    const delBefore = state.calls.installedDelete;
    const { runId } = await runUninstall(PRODUCT, "DELETE", 0);
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("SUCCESS");
    expect(fs.existsSync(env.productDataDir(PRODUCT))).toBe(false);
    expect(state.calls.installedDelete).toBe(delBefore + 1);
    expect(state.installed.has(PRODUCT)).toBe(false);
    // El run declara la eliminación permanente en el paso CLEAN
    const steps = (row?.steps ?? []) as Array<{ step: string; status: string; detail?: string }>;
    expect(steps.find(s => s.step === "CLEAN")?.detail).toContain("eliminados permanentemente");
  });
});

describe("runUninstall — fail-closed", () => {
  test("producto no instalado → run FAILURE con PRODUCT_NOT_INSTALLED", async () => {
    seedDataDir();
    state.installed.clear();
    const { runId } = await runUninstall(PRODUCT, "KEEP", 0);
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("FAILURE");
    expect(String(row?.error)).toBe("PRODUCT_NOT_INSTALLED");
    // No se tocó nada: los datos siguen en disco
    expect(fs.existsSync(env.productDataDir(PRODUCT))).toBe(true);
    expect(state.calls.installedDelete).toBe(0);
  });
});
