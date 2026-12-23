import { handle } from "@/server/api/router";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = (req: Request) => handle(req);
export const POST = (req: Request) => handle(req);
export const PATCH = (req: Request) => handle(req);
