import { execFileSync } from "node:child_process";

try {
  const insideWorkTree = execFileSync(
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
  ).trim();
  if (insideWorkTree !== "true") process.exit(0);
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
    stdio: "inherit",
  });
} catch {
  // Package installs outside a Git work tree do not need local hooks.
}
