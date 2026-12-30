/**
 * Loaded before a command, or by a test: what is meant for the services on
 * the Internet goes to the fake ones, on this computer.
 */
export function sendToFakes(origin: string): () => void {
  const { fetch } = globalThis;
  globalThis.fetch = (input, init) => {
    const url = new URL(`${input}`);
    // The fake Moodle, on this computer too.
    if (url.hostname === "127.0.0.1") return fetch(input, init);
    // `new URL` hides a port that is the usual one: look at what was written.
    if (!`${input}`.startsWith(`https://${url.hostname}/`)) {
      throw new Error("not the exact address of a service");
    }
    return fetch(`${origin}/${url.hostname}${url.pathname}${url.search}`, init);
  };
  return () => {
    globalThis.fetch = fetch;
  };
}

const { FAKE_SERVICES } = process.env;
if (FAKE_SERVICES) sendToFakes(FAKE_SERVICES);
