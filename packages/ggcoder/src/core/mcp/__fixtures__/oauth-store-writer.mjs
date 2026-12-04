// One of several processes saving its own servers to the same file at once.
import { McpOAuthStore } from "../oauth-store.ts";

const [file, writer, count] = process.argv.slice(2);
process.stdout.write("ready\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
const store = new McpOAuthStore(file);
for (let i = 0; i < Number(count); i++) {
  await store.patch(`${writer}-${i}`, {
    tokens: { access_token: `${writer}-${i}`, token_type: "Bearer" },
  });
}
process.exit(0);
