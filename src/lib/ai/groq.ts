// Llamadas a Groq respetando su límite de tokens por minuto (TPM).
// Groq cuenta la entrada más max_completion_tokens de cada petición: una sola
// petición mayor que el límite nunca pasa, por mucho que se espere.
const URL_GROQ = "https://api.groq.com/openai/v1/chat/completions";

// Límite del modelo que redacta. Si se sube de plan, basta cambiar la variable.
export const TOKENS_POR_MINUTO =
  Number(process.env.GROQ_TOKENS_POR_MINUTO) || 8000;
// Margen: el conteo por caracteres es aproximado.
export const TOKENS_POR_PETICION = Math.floor(TOKENS_POR_MINUTO * 0.92);
export const TOKENS_SALIDA = 3800;

const ESPERA_MAXIMA = 90;

// `esperar` (segundos) indica que tiene sentido repetir la petición.
export class ErrorGroq extends Error {
  constructor(
    mensaje: string,
    readonly status: number,
    readonly esperar?: number,
  ) {
    super(mensaje);
  }
}
// Groq a veces no logra producir un JSON válido (json_validate_failed).
export class ErrorJson extends ErrorGroq {}
export class ErrorDemasiadoGrande extends ErrorGroq {}

export interface FuenteContexto {
  origen: string;
  titulo: string;
  url: string;
  resumen: string;
}

// Caracteres de fuentes que caben en una petición, descontando las
// instrucciones (español, ~3 caracteres por token) y la respuesta.
export function caracteresParaFuentes(instrucciones: number) {
  const libres =
    TOKENS_POR_PETICION - TOKENS_SALIDA - Math.ceil(instrucciones / 3);
  return Math.max(2000, Math.floor(libres * 3.5));
}

// Reparte el espacio entre las fuentes recortando los resúmenes.
export function armarContexto(fuentes: FuenteContexto[], maximo: number) {
  const cuota = Math.floor(maximo / Math.max(1, fuentes.length));
  return fuentes
    .map((f, i) => {
      const inicio = `\n--- [Fuente ${i + 1} | ${f.origen.slice(0, 80)}] ---\nTítulo: ${f.titulo.slice(0, 160)}\nURL: ${f.url}\nResumen: `;
      return `${inicio}${f.resumen.slice(0, Math.max(150, cuota - inicio.length - 1))}\n`;
    })
    .join("");
}

// Con muchas fuentes, cada parte del artículo trabaja con la mitad: así se usan
// todas sin dejar los resúmenes en una línea.
export function fuentesDeParte<T>(fuentes: T[], parte: number) {
  if (fuentes.length < 8) return fuentes;
  return fuentes.filter((_, i) => i % 2 === parte);
}

// Segundos hasta que haya cupo para otra petición. El cupo se recupera de forma
// continua, así que solo se espera lo que falta.
export function esperaParaSiguiente(cabeceras: Headers) {
  const limite = Number(cabeceras.get("x-ratelimit-limit-tokens"));
  const quedan = cabeceras.get("x-ratelimit-remaining-tokens");
  if (!limite || quedan === null) return 0;
  const faltan = Math.min(TOKENS_POR_PETICION, limite) - Number(quedan);
  if (!(faltan > 0)) return 0;
  return Math.min(ESPERA_MAXIMA, Math.ceil(faltan / (limite / 60)) + 1);
}

function errorDeGroq(
  status: number,
  error: { code?: string; message?: string } | undefined,
  retryAfter: string | null,
) {
  const mensaje = error?.message ?? "";
  if (error?.code === "json_validate_failed") {
    return new ErrorJson("La IA devolvió una respuesta incompleta.", 502, 1);
  }
  if (status === 413) {
    return new ErrorDemasiadoGrande(
      "La petición supera el límite de tokens por minuto de Groq.",
      413,
    );
  }
  if (status === 429) {
    const segundos = Math.ceil(Number(retryAfter)) || 20;
    if (/per day|\b[TR]PD\b/i.test(mensaje) || segundos > ESPERA_MAXIMA) {
      return new ErrorGroq(
        "Se alcanzó el límite de uso de Groq. Inténtalo de nuevo más tarde.",
        429,
      );
    }
    return new ErrorGroq("El servicio de IA está ocupado.", 429, segundos + 1);
  }
  if (status >= 498) {
    return new ErrorGroq("El servicio de IA no está disponible.", 502, 5);
  }
  return new ErrorGroq(`Error de Groq: ${mensaje || status}`, 502);
}

export async function pedirJsonGroq(cuerpo: object, apiKey: string) {
  let res: Response;
  let texto: string;
  try {
    res = await fetch(URL_GROQ, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(45_000),
    });
    texto = await res.text();
  } catch {
    throw new ErrorGroq("No se pudo conectar con el servicio de IA.", 502, 5);
  }

  let datos;
  try {
    datos = JSON.parse(texto);
  } catch {}
  if (!res.ok || datos?.error) {
    console.error("Groq respondió", res.status, datos?.error?.message);
    throw errorDeGroq(res.status, datos?.error, res.headers.get("retry-after"));
  }

  try {
    const json = JSON.parse(datos.choices[0].message.content);
    if (!json || typeof json !== "object") throw new Error();
    return { json, esperar: esperaParaSiguiente(res.headers) };
  } catch {
    throw new ErrorJson("La IA devolvió una respuesta incompleta.", 502, 1);
  }
}
