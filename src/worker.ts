import { handle, type Env } from "./cloudflare/app"
import { keySet } from "./cloudflare/auth"
import { sweep } from "./cloudflare/storage"
import type { Guides } from "./core/service"

declare const CUBB_GUIDES: Guides

export default {
  fetch(request: Request, env: Env) {
    return handle(request, env, keySet(env.ACCESS_ISSUER), CUBB_GUIDES)
  },
  scheduled(_event: unknown, env: Env) {
    return sweep(env)
  },
}
