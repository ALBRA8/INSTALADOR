/**
 * ALBRA — Tests del Installer Engine (core/installer.ts): instalación
 * TRANSACCIONAL y ROLLBACK.
 *
 * Ejecutan el flujo real de runInstall (DISCOVER → … → START) contra el
 * fake de Prisma y un ALBRA_HOME temporal real, con la bóveda de paquetes
 * poblada con un paquete VÁLIDO construido por package/format.ts (firma
 * hmac-dev explícita). Solo los motores externos (adaptador de plataforma,
 * contrato, arranque de servicio y salud) se sustituyen; deps, github y
 * container-deploy quedan REALES (sus funciones no se invocan aquí).
 *
 *   - START fallido → run FAILURE + staging eliminado + registro limpio
 *     (el rollback vuelve a un estado consistente).
 *   - Sin accessKey → ACCESS falla fail-closed ANTES de descargar nada y no
 *     queda staging ni registro.
 *   - Paquete corrupto en la bóveda → PACKAGE_INVALID (VERIFY) y nada staged.
 *   - START saludable → run SUCCESS con commit transaccional en app/.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, mock, test } from "bun:test";
import { installFakeDb, type FakeDbState } from "./testing/fake-db";

// ALBRA_HOME REAL y aislado ANTES de importar cualquier módulo de albra
// (PATHS se calcula en la carga de env.ts).
const albraHome = await fsp.mkdtemp(path.join(os.tmpdir(), "albra-installer-test-"));
process.env.ALBRA_HOME = albraHome;

const state: FakeDbState = installFakeDb();

// ── Motores externos simulados ──
let startProductCoreResult: { ok: boolean; error?: string; port?: number | null } = {
  ok: false,
  error: "SIMULATED_START_FAILURE",
};

mock.module("@/lib/albra/core/runtime", () => ({
  startProductCore: async () => startProductCoreResult,
  stopProductCore: async () => ({ ok: true }),
  startProduct: async () => ({ ok: true }),
  stopProduct: async () => ({ ok: true }),
  restartProduct: async () => ({ ok: true }),
  getRuntimeEvidence: async () => ({ osState: "PROCESS" }),
}));
mock.module("@/lib/albra/core/audit", () => ({ audit: async () => ({}) }));
mock.module("@/lib/albra/core/logger", () => ({ log: async () => ({}) }));
mock.module("@/lib/albra/core/registry", () => ({
  getContainerDeployment: async () => null,
  listContainerDeployments: async () => [],
  registerContainerDeployment: async () => ({}),
  updateContainerDeploymentState: async () => ({}),
  getInstalled: async () => null,
  requireInstalled: async () => ({}),
  listInstalled: async () => [],
  setState: async () => ({}),
  isLocked: () => false,
  withLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));
mock.module("@/lib/albra/core/access-key", () => ({
  accessApiUrl: () => "http://127.0.0.1:9999",
  accessApiLabel: () => "mock",
  readIssuedKeys: () => ({ keys: [] }),
  writeIssuedKeys: () => ({}),
  upsertIssuedKey: () => ({}),
  issueDemoKey: () => ({}),
  getOrCreateServiceKey: async () => "k".repeat(64),
  validateProjectAccessKey: async () => ({ ok: true, plan: "PRO", licensee: "Laboratorio ALBRA" }),
  accessRejectMessage: () => "rechazo (mock)",
}));
mock.module("@/lib/albra/adapters", () => ({
  getDeploymentAdapter: () => ({
    info: () => ({ platform: "linux", arch: "x64", platformVersion: "6.1.0", freeDiskMB: 64000 }),
    findFreePort: async () => 4100,
  }),
}));
mock.module("@/lib/albra/contracts", () => ({
  parseProductContract: (c: unknown) => ({ ok: true, contract: c }),
  checkCompatibility: () => ({ result: "COMPATIBLE", reasons: [] }),
}));

const MINIMAL_CONTRACT = {
  productId: "test-product",
  configuration: { fields: [] },
  providers: { providers: [] },
  requirements: { minDiskMB: 1, preferredPorts: [4100] },
  dependencies: [],
};

mock.module("@/lib/albra/products/catalog", () => ({
  // SUPERSET del catálogo real (bun test comparte el registro de módulos)
  CRM_SEEDS: {},
  LEADS_SEEDS: {},
  CONTAINER_DEPLOYMENT_SOURCES: {},
  CHISMOSO_DEPLOYMENT_JSON: "",
  PANEL_DEPLOYMENT_JSON: "",
  CATALOG: [],
  PACKAGE_BUILDS: [{ packageId: "test-product", version: "1.0.0", contract: MINIMAL_CONTRACT }],
  fileEntries: (files: Array<{ path: string; content: string }>) => files.map(f => ({ path: f.path, sha256: "", content: f.content, encoding: "utf8" as const })),
  getContractFor: () => null,
  getLatestVersion: () => undefined,
  getBaseVersion: (id: string) => (id === "test-product" ? "1.0.0" : null),
}));
mock.module("@/lib/albra/products/data", () => ({
  // SUPERSET de products/data real (bun test comparte registro de módulos)
  seedProductData: async () => 0,
  exportProductData: async () => ({ rows: [] }),
  importProductData: async () => ({ imported: 0 }),
  clearProductData: async () => ({}),
  getProductMeta: async () => null,
  setProductMeta: async () => ({}),
}));
// NOTA: deps, sources/github y container-deploy NO se mockean: sus funciones
// reales no se invocan en este flujo (sin runtimes, sin scripts, sin
// deployment declarado) y otros test files ejercitan los módulos reales.
mock.module("@/lib/albra/core/health", () => ({
  runHealthChecks: async () => ({ overall: "HEALTHY", checks: [] }),
  latestHealth: async () => null,
}));

// Módulos bajo prueba y helpers reales (bóveda, runs, env)
const format = await import("@/lib/albra/package/format");
const { runInstall } = await import("./installer");
const { awaitRun, getRun } = await import("./runs");
const env = await import("@/lib/albra/env");

const APP_CONTENT = "console.log('hola ALBRA');";

function buildVaultPackage(): ReturnType<typeof format.buildPackage> {
  return format.buildPackage(
    {
      manifest: {
        packageId: "test-product",
        version: "1.0.0",
        channel: "stable",
        displayName: "Producto de prueba",
        createdAt: new Date().toISOString(),
        metadata: {},
      },
      contract: MINIMAL_CONTRACT,
      payload: {
        application: [
          { path: "app/main.js", sha256: crypto.createHash("sha256").update(APP_CONTENT, "utf-8").digest("hex"), content: APP_CONTENT, encoding: "utf8" },
        ],
        seeds: {},
        migrations: [],
        deployment: { adapter: "process", installStrategy: "files" },
      },
    },
    { signer: "hmac-dev" },
  );
}

/** Escribe la bóveda con el paquete VÁLIDO (o uno corrupto para el test de VERIFY). */
function seedVault(pkg?: ReturnType<typeof format.buildPackage>): void {
  format.writePackageFile(pkg ?? buildVaultPackage());
}

function corruptVaultPackage(): ReturnType<typeof format.buildPackage> {
  const pkg = buildVaultPackage();
  // Contenido alterado conservando el sha256 declarado → FILE_CHECKSUM_MISMATCH
  (pkg.payload.application[0] as { content: string }).content = "process.exit(1); // tampered";
  return pkg;
}

seedVault();

describe("runInstall — ROLLBACK transaccional", () => {
  test("START fallido → run FAILURE, staging eliminado y registro del producto limpio", async () => {
    const delBefore = state.calls.installedDelete;
    const { runId } = await runInstall("test-product", { paceMs: 0, accessKey: "KEY-OK" });
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("FAILURE");
    expect(String(row?.error)).toContain("SERVICE_START_FAILED");

    // ROLLBACK: el staging de ESTE run ya no existe
    const staging = env.productStagingDir("test-product", runId);
    expect(fs.existsSync(staging)).toBe(false);

    // ROLLBACK: el registro quedó consistente (entrada INSTALLED sin runtimeHandle → eliminada)
    expect(state.calls.installedDelete).toBe(delBefore + 1);
    expect(state.installed.has("test-product")).toBe(false);

    // Pasos: START FAILURE, lo posterior SKIPPED
    const steps = (row?.steps ?? []) as Array<{ step: string; status: string; detail?: string }>;
    const startStep = steps.find(s => s.step === "START");
    expect(startStep?.status).toBe("FAILURE");
    expect(steps.find(s => s.step === "COMPLETE")?.status).toBe("SKIPPED");
  });

  test("sin accessKey → ACCESS falla fail-closed antes de descargar y NO deja staging", async () => {
    const delBefore = state.calls.installedDelete;
    const { runId } = await runInstall("test-product", { paceMs: 0 });
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("FAILURE");
    expect(String(row?.error)).toContain("ACCESS_KEY_REQUIRED");

    const productDir = path.join(env.PATHS.products, "test-product");
    const stagingDirs = fs.existsSync(productDir)
      ? fs.readdirSync(productDir).filter(d => d.startsWith("staging-"))
      : [];
    expect(stagingDirs).toEqual([]);
    expect(state.calls.installedDelete).toBe(delBefore);
    expect(state.installed.has("test-product")).toBe(false);
  });

  test("paquete corrupto en la bóveda → PACKAGE_INVALID en VERIFY y nada staged", async () => {
    seedVault(corruptVaultPackage());
    const delBefore = state.calls.installedDelete;
    try {
      const { runId } = await runInstall("test-product", { paceMs: 0, accessKey: "KEY-OK" });
      await awaitRun(runId);
      const row = await getRun(runId);
      expect(row?.status).toBe("FAILURE");
      expect(String(row?.error)).toContain("PACKAGE_INVALID");
      expect(String(row?.error)).toContain("FILE_CHECKSUM_MISMATCH");

      const productDir = path.join(env.PATHS.products, "test-product");
      const stagingDirs = fs.existsSync(productDir)
        ? fs.readdirSync(productDir).filter(d => d.startsWith("staging-"))
        : [];
      expect(stagingDirs).toEqual([]);
      expect(state.calls.installedDelete).toBe(delBefore);
    } finally {
      seedVault(); // restaurar bóveda válida para el resto de tests
    }
  });
});

describe("runInstall — camino feliz con commit transaccional", () => {
  test("START saludable → SUCCESS, app committed en productAppDir y registro INSTALLED", async () => {
    startProductCoreResult = { ok: true, port: 4100 };
    const { runId } = await runInstall("test-product", { paceMs: 0, accessKey: "KEY-OK" });
    await awaitRun(runId);

    const row = await getRun(runId);
    expect(row?.status).toBe("SUCCESS");
    expect(row?.error).toBeUndefined();

    // COMMIT: staging → app con el archivo del paquete
    const appMain = path.join(env.productAppDir("test-product"), "app", "main.js");
    expect(fs.readFileSync(appMain, "utf-8")).toBe(APP_CONTENT);

    // El staging ya no existe (fue renombrado, no copiado)
    expect(fs.existsSync(env.productStagingDir("test-product", runId))).toBe(false);

    // Registro: instalado con estado INSTALLED y packageHash verificable
    const reg = state.installed.get("test-product") as Record<string, unknown> | undefined;
    expect(reg?.state).toBe("INSTALLED");
    expect(reg?.version).toBe("1.0.0");
    expect(String(reg?.packageHash)).toMatch(/^[0-9a-f]{64}$/);

    const steps = (row?.steps ?? []) as Array<{ step: string; status: string }>;
    for (const step of ["DISCOVER", "ACCESS", "DOWNLOAD", "VERIFY", "PREPARE", "INSTALL", "CONFIGURE", "INITIALIZE", "REGISTER", "START", "HEALTH", "COMPLETE"]) {
      const found = steps.find(s => s.step === step);
      expect(found?.status).toBe("SUCCESS");
    }
    // PREFLIGHT siempre deja el aviso ACCESS_GATE (WARNING deliberado del motor)
    expect(steps.find(s => s.step === "PREFLIGHT")?.status).toBe("WARNING");
  });

  test("producto desconocido en la bóveda → PACKAGE_NOT_FOUND", async () => {
    const { runId } = await runInstall("producto-inexistente", { paceMs: 0, accessKey: "KEY-OK" });
    await awaitRun(runId);
    const row = await getRun(runId);
    expect(row?.status).toBe("FAILURE");
    expect(String(row?.error)).toContain("PACKAGE_NOT_FOUND");
  });
});
