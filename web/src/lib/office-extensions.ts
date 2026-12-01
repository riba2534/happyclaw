/**
 * The file extensions Office preview converts to PDF: the server
 * (src/office-preview.ts) accepts exactly these, and the Web offers a
 * preview for the same ones.
 */
export const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
]);
