import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import esbuild from "esbuild"

const root = resolve(import.meta.dirname)
const distDir = resolve(root, "dist")
const apiBase = (
  process.env.SOVEREIGN_CHAT_API_BASE ?? "https://sovereign-chat-api.omni-aura.workers.dev"
).replace(/\/+$/, "")

mkdirSync(distDir, { recursive: true })

const watch = process.argv.includes("--watch")

function copyStatic() {
  const html = readFileSync(resolve(root, "src/index.html"), "utf8").replace(
    "__API_BASE__",
    apiBase
  )
  writeFileSync(resolve(distDir, "index.html"), html)
  cpSync(resolve(root, "src/styles.css"), resolve(distDir, "styles.css"))
  const pubDir = resolve(root, "public")
  if (existsSync(pubDir)) {
    cpSync(pubDir, distDir, { recursive: true })
  }
}

const ctx = await esbuild.context({
  entryPoints: [resolve(root, "src/main.ts")],
  bundle: true,
  format: "esm",
  target: ["es2022"],
  minify: !watch,
  sourcemap: watch,
  outfile: resolve(distDir, "app.js"),
  define: {
    __SOVEREIGN_CHAT_API_BASE__: JSON.stringify(apiBase),
  },
})

copyStatic()

if (watch) {
  await ctx.watch()
  console.log(`Watching sovereign-chat-web (API: ${apiBase})`)
} else {
  await ctx.rebuild()
  await ctx.dispose()
  console.log(`Built dist/ (API: ${apiBase})`)
}
