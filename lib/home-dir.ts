import os from "node:os";

/**
 * Resolve the user's home directory through an indirection Next's bundled
 * @vercel/nft cannot statically evaluate. A direct `os.homedir()` in server
 * code makes tracing glob the whole user profile, which is fatal on Windows
 * profile junctions (EPERM scandir Application Data) during `next build`.
 */
export function homedir(): string {
  return Reflect.apply(os.homedir, os, []);
}
