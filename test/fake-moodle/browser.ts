import type { FakeMoodle } from "./server.ts";

/** A tiny browser: keeps cookies, follows redirects. */
export class Browser {
  readonly cookies = new Map<string, string>();

  async open(url: string, init: RequestInit = {}): Promise<Response> {
    const cookie = [...this.cookies].map((pair) => pair.join("=")).join("; ");
    const response = await fetch(url, {
      ...init,
      headers: { cookie },
      redirect: "manual",
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (name && value) this.cookies.set(name, value);
    }
    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel();
    return this.open(new URL(location, url).href);
  }

  /** Goes through the single sign-on form, like the user would. */
  async signIn(
    moodle: FakeMoodle,
    credentials = moodle.credentials,
  ): Promise<Response> {
    const form = await this.open(`${moodle.url}/login/index.php`);
    const html = await form.text();
    const execution = /name="execution"[^>]*value="([^"]+)"/.exec(html)?.[1];
    return this.open(form.url, {
      method: "POST",
      body: new URLSearchParams({ ...credentials, execution: execution ?? "" }),
    });
  }
}
