import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Native workerd failures are outside Vitest's assertion/error collection.
// Keep the complete output visible, but make these failures fail the test command.
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const child = spawn(
  process.execPath,
  [
    fileURLToPath(
      new URL("../node_modules/vitest/vitest.mjs", import.meta.url),
    ),
    "run",
    ...args,
  ],
  {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: ["inherit", "pipe", "pipe"],
  },
);
let runtimeFailure = false;
function forward(source, target) {
  let tail = "";
  source.on("data", (chunk) => {
    target.write(chunk);
    const text = tail + chunk.toString();
    if (
      /uncaught exception;|The Workers runtime canceled this request|An RPC result was not disposed properly/i.test(
        text,
      )
    )
      runtimeFailure = true;
    tail = text.slice(-256);
  });
}
forward(child.stdout, process.stdout);
forward(child.stderr, process.stderr);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error("无法启动 Edge 验证：", error.message);
  process.exitCode = 1;
});
child.on("close", (code, signal) => {
  if (runtimeFailure)
    console.error(
      "Edge 验证失败：检测到 workerd 后台未捕获异常，不能只按 Vitest 断言结果判定通过。",
    );
  process.exitCode = signal ? 1 : code || (runtimeFailure ? 1 : 0);
});
