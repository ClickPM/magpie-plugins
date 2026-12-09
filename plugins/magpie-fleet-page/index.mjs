// Minimal host entrypoint so Magpie recognizes magpie.page.service (port 3431).
// The actual HTTP service runs in the magpie-fleet sidecar process.
export default async function magpieFleetPagePlugin() {
  return {};
}
