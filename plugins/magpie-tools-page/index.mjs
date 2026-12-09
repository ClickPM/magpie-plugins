// Minimal host entrypoint so Magpie recognizes magpie.page.service (port 3432).
// The actual HTTP service runs in the magpie-tools sidecar process.
export default async function magpieToolsPagePlugin() {
  return {};
}
