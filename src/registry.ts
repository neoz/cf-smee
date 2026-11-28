import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

export class Registry extends DurableObject<Env> {}
