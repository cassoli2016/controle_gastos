/**
 * Prepara o print no navegador, antes do envio: a requisição tem limite de 4 MB
 * e um print de celular em PNG passa disso com facilidade.
 *
 * Print com rolagem (muito alto) é FATIADO em vez de encolhido: reduzido
 * inteiro, o texto ficaria ilegível. As fatias se sobrepõem para nenhuma linha
 * ficar cortada nas duas; a repetição sai na conferência, como em prints
 * tirados à mão.
 */
const MAX_WIDTH = 1600;
const TILE_HEIGHT = 2000;
const TILE_OVERLAP = 260;
const JPEG_QUALITY = 0.85;

/** Recortes verticais [topo, altura] que cobrem a imagem com sobreposição. */
export function tileRanges(height: number, tile = TILE_HEIGHT, overlap = TILE_OVERLAP): [number, number][] {
  // Pouco acima do limite não compensa uma fatia só para a sobra.
  if (height <= tile * 1.25) return [[0, height]];
  const out: [number, number][] = [];
  for (let top = 0; ; top += tile - overlap) {
    out.push([top, Math.min(tile, height - top)]);
    if (top + tile >= height) return out;
  }
}

/** Uma imagem escolhida → um ou mais JPEGs prontos para enviar. */
export async function preparePrint(file: Blob): Promise<Blob[]> {
  const bitmap = await createImageBitmap(file);
  try {
    // Só a largura limita: em print de celular (alto), ela já está perto do original.
    const scale = Math.min(1, MAX_WIDTH / bitmap.width);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const tiles: Blob[] = [];
    for (const [top, h] of tileRanges(height)) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas indisponível");
      // Fundo branco: transparência em PNG viraria preto no JPEG.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, h);
      ctx.drawImage(bitmap, 0, top / scale, bitmap.width, h / scale, 0, 0, width, h);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", JPEG_QUALITY));
      if (!blob) throw new Error("falha ao converter a imagem");
      tiles.push(blob);
    }
    return tiles;
  } finally {
    bitmap.close();
  }
}
