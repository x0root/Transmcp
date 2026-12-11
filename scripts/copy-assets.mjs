import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = join(root, "src", "web", "index.html");
const destination = join(root, "dist", "web", "index.html");

mkdirSync(dirname(destination), { recursive: true });
copyFileSync(source, destination);
console.log(`copied dashboard → ${destination}`);
