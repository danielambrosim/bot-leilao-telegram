export type MimeDocumento = 'application/pdf' | 'image/jpeg' | 'image/png';

/**
 * Descobre o tipo REAL do arquivo pelos primeiros bytes (assinatura / "magic bytes").
 * O tipo informado pelo celular (mime_type do Telegram) pode ser falsificado; este não.
 */
export function detectarMime(conteudo: Buffer): MimeDocumento | null {
  if (conteudo.length >= 5 && conteudo.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (conteudo.length >= 3 && conteudo[0] === 0xff && conteudo[1] === 0xd8 && conteudo[2] === 0xff) return 'image/jpeg';
  if (conteudo.length >= 8 && conteudo.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  return null;
}

export class ArquivoInvalidoError extends Error {
  constructor(public tipo: string) {
    super(`Conteúdo do arquivo não corresponde ao tipo informado (${tipo})`);
  }
}
