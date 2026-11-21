import { NextResponse } from "next/server";
import { describeContract } from "@/lib/albra/core/ops";

/**
 * GET /api — health + versión del INSTALADOR.
 *
 * Endpoint de arranque (liveness/readiness ligero) para comprobaciones de
 * infraestructura y para verificar la versión del contrato de operaciones
 * EEC que sirve esta instancia. La salud completa del sistema vive en
 * /api/system; el contrato autenticado en /api/ops.
 */
export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "albra-instalador",
    role: "INSTALADOR (máquina de 15 pasos + contrato EEC)",
    contractVersion: describeContract().contractVersion,
    time: new Date().toISOString(),
  });
}
