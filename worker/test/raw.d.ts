// Vite's `?raw` import: the file's text. Used to read wrangler.toml in a test.
declare module "*.toml?raw" { const text: string; export default text; }
