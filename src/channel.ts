import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

export class Channel extends DurableObject<Env> {}
