// Vite отдаёт CSS Modules объектом с именами классов
declare module '*.module.css' {
  const classes: Record<string, string>;
  export default classes;
}
declare module '*.css';
declare module '@fontsource/*';
declare module '@fontsource-variable/*';
