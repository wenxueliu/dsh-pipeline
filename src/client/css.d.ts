/** `styles.css` is imported as text by the client build (esbuild `text` loader). */
declare module '*.css' {
  const content: string
  export default content
}
