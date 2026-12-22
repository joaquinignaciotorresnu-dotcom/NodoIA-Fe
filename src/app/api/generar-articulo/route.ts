import { NextResponse } from "next/server";
import {
  armarContexto,
  caracteresParaFuentes,
  ErrorDemasiadoGrande,
  ErrorGroq,
  ErrorJson,
  fuentesDeParte,
  pedirJsonGroq,
  TOKENS_SALIDA,
} from "@/lib/ai/groq";
import { tienePermiso } from "@/lib/auth/roles";
import { usuarioActual } from "@/lib/auth/session";

export const maxDuration = 60;

interface FuenteCientifica {
  origen: string;
  titulo: string;
  url: string;
  resumen: string;
}

interface ParrafoArticulo {
  texto: string;
  fuente_url: string;
}

async function interpretarPromptUsuario(inputUsuario: string, apiKey: string) {
  const promptSistema = `
    Eres un bibliotecario científico experto. Analiza la petición informal de un usuario y extrae:
    1. "tema_limpio": El tema central redactado de forma formal y académica en español (elimina muletillas como "dame un texto sobre" o "quiero saber de").
    2. "query_en": De 3 a 4 palabras clave técnicas en INGLÉS ideales para buscar artículos en revistas científicas internacionales (separadas por espacios, sin operadores booleanos).

    Responde ÚNICAMENTE con un objeto JSON válido:
    {"tema_limpio": "...", "query_en": "..."}
  `;

  let resultado: Record<string, string> = {};
  try {
    const respuesta = await pedirJsonGroq(
      {
        model: "openai/gpt-oss-20b",
        messages: [
          { role: "system", content: promptSistema },
          { role: "user", content: inputUsuario },
        ],
        response_format: { type: "json_object" },
        reasoning_effort: "low",
        temperature: 0.1,
      },
      apiKey,
    );
    resultado = respuesta.json;
  } catch (error) {
    // Este paso solo mejora la búsqueda: si falla el JSON, se usa lo escrito.
    if (!(error instanceof ErrorJson)) throw error;
  }

  return {
    tema_limpio: resultado.tema_limpio || inputUsuario,
    keywords_en: resultado.query_en || resultado.keywords_en || inputUsuario,
  };
}

async function buscarOpenAlex(queryEn: string, maxRes = 5): Promise<FuenteCientifica[]> {
  try {
    const q = encodeURIComponent(queryEn);
    const url = `https://api.openalex.org/works?search=${q}&per-page=${maxRes}&filter=has_abstract:true`;
    const res = await fetch(url, {
      headers: { "User-Agent": "mailto:investigacion@proyecto.edu" },
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    const fuentes: FuenteCientifica[] = [];

    for (const item of data.results || []) {
      const invIndex: Record<string, number[]> = item.abstract_inverted_index || {};
      const palabras: Record<number, string> = {};
      for (const [palabra, posiciones] of Object.entries(invIndex)) {
        for (const pos of posiciones) palabras[pos] = palabra;
      }
      const resumen = Object.keys(palabras)
        .map(Number)
        .sort((a, b) => a - b)
        .map((i) => palabras[i])
        .join(" ");

      const urlReal = item.doi || item.primary_location?.landing_page_url || item.id;
      const revista = item.primary_location?.source?.display_name || "Publicación Académica";
      const anio = item.publication_year || "";

      if (resumen && urlReal) {
        fuentes.push({
          origen: `OpenAlex | ${revista} (${anio})`,
          titulo: item.title || "Sin título",
          url: urlReal,
          resumen: resumen.slice(0, 1800),
        });
      }
    }
    return fuentes;
  } catch {
    return [];
  }
}

async function buscarSemanticScholar(queryEn: string, maxRes = 5): Promise<FuenteCientifica[]> {
  try {
    const q = encodeURIComponent(queryEn);
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${q}&limit=${maxRes}&fields=title,abstract,url,venue,year`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    const fuentes: FuenteCientifica[] = [];

    for (const item of data.data || []) {
      if (item.abstract && item.url) {
        fuentes.push({
          origen: `Semantic Scholar | ${item.venue || "Semantic Scholar"} (${item.year || ""})`,
          titulo: item.title || "",
          url: item.url,
          resumen: item.abstract.slice(0, 1800),
        });
      }
    }
    return fuentes;
  } catch {
    return [];
  }
}

async function buscarCrossRef(queryEn: string, maxRes = 4): Promise<FuenteCientifica[]> {
  try {
    const q = encodeURIComponent(queryEn);
    const url = `https://api.crossref.org/works?query=${q}&rows=${maxRes}&filter=has-abstract:true`;
    const res = await fetch(url, {
      headers: { "User-Agent": "InvestigacionAcademica/1.0 (mailto:contacto@proyecto.edu)" },
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    const fuentes: FuenteCientifica[] = [];

    for (const item of data.message?.items || []) {
      const titulo = (item.title || ["Sin título"])[0];
      const resumenRaw: string = item.abstract || "";
      const resumen = resumenRaw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const urlReal = item.URL || (item.DOI ? `https://doi.org/${item.DOI}` : "");
      const revista = (item["container-title"] || ["Revista Indexada CrossRef"])[0];

      if (resumen.length > 100 && urlReal) {
        fuentes.push({
          origen: `CrossRef | ${revista}`,
          titulo,
          url: urlReal,
          resumen: resumen.slice(0, 1800),
        });
      }
    }
    return fuentes;
  } catch {
    return [];
  }
}

async function buscarArxiv(queryEn: string, maxRes = 3): Promise<FuenteCientifica[]> {
  try {
    const q = encodeURIComponent(queryEn);
    const url = `https://export.arxiv.org/api/query?search_query=ti:${q}+OR+abs:${q}&start=0&max_results=${maxRes}&sortBy=relevance`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const xml = await res.text();
    const fuentes: FuenteCientifica[] = [];

    const entries = xml.match(/<entry>([\s\S]*?)<\/entry>/g) || [];
    for (const entry of entries) {
      const titulo = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.replace(/\s+/g, " ").trim() || "";
      const urlId = entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]?.trim() || "";
      const summary = entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.replace(/\s+/g, " ").trim() || "";

      if (titulo && urlId && summary) {
        fuentes.push({
          origen: "Repositorio ArXiv",
          titulo,
          url: urlId,
          resumen: summary.slice(0, 1800),
        });
      }
    }
    return fuentes;
  } catch {
    return [];
  }
}

async function recopilarFuentesVariadas(queryEn: string) {
  const [f1, f2, f3, f4] = await Promise.all([
    buscarOpenAlex(queryEn, 5),
    buscarSemanticScholar(queryEn, 5),
    buscarCrossRef(queryEn, 4),
    buscarArxiv(queryEn, 3),
  ]);

  const todas = [...f1, ...f2, ...f3, ...f4];
  const vistas = new Set<string>();
  const fuentesUnicas: FuenteCientifica[] = [];

  todas.forEach((f) => {
    const clave = f.titulo.toLowerCase().trim().slice(0, 45);
    if (!vistas.has(clave)) {
      vistas.add(clave);
      fuentesUnicas.push(f);
    }
  });

  return fuentesUnicas;
}

async function llamarBloqueGroq(
  temaLimpio: string,
  fuentes: FuenteCientifica[],
  estructuraJson: string,
  apiKey: string,
): Promise<{ json: Record<string, ParrafoArticulo[]>; esperar: number }> {
  const promptSistema = `
    Eres un investigador senior redactando un artículo científico de revisión para una revista indexada (Q1/Q2).
    Reglas estrictas de redacción y rigor académico:
    1. EXTENSIÓN Y PROFUNDIDAD: Cada párrafo debe ser extenso, analítico y exhaustivo (entre 115 y 160 palabras por párrafo), desarrollando fundamentos técnicos, mecanismos, metodologías y contrastes entre autores con lenguaje académico impecable en español.
    2. CERO ALUCINACIONES: Usa exclusivamente los datos, nombres exactos de datasets/modelos y URLs entregados en las fuentes. PROHIBIDO inventar porcentajes, métricas, experimentos propios o enlaces que no figuren literalmente en el texto fuente.
    3. DIVERSIDAD DE CITAS: Integra y contrasta la mayor variedad posible de las fuentes proporcionadas, citando los estudios en la narrativa y asignando a cada párrafo su URL exacta correspondiente.
    4. Responde ÚNICAMENTE con un objeto JSON válido siguiendo exactamente este esquema:
    ${estructuraJson}
  `;

  const pedir = (maximo: number) =>
    pedirJsonGroq(
      {
        model: "openai/gpt-oss-120b",
        messages: [
          { role: "system", content: promptSistema },
          {
            role: "user",
            content: `Tema del artículo: ${temaLimpio}\n\nBase bibliográfica recopilada:\n${armarContexto(fuentes, maximo)}`,
          },
        ],
        response_format: { type: "json_object" },
        reasoning_effort: "low",
        temperature: 0.1,
        max_completion_tokens: TOKENS_SALIDA,
      },
      apiKey,
    );

  const maximo = caracteresParaFuentes(
    promptSistema.length + temaLimpio.length,
  );
  try {
    return await pedir(maximo);
  } catch (error) {
    // El tamaño es una estimación: si aun así no cabe, se recorta a la mitad.
    if (error instanceof ErrorDemasiadoGrande) return pedir(maximo / 2);
    throw error;
  }
}

const ESQUEMAS = [
  `{
  "TITULO": [{"texto": "Título académico completo y formal", "fuente_url": "URL principal"}],
  "RESUMEN": [
    {"texto": "Párrafo 1 (Contexto general, relevancia científica y objetivo de la revisión, ~130 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Enfoque metodológico de la revisión, síntesis de hallazgos y aportes, ~130 palabras)", "fuente_url": "URL"}
  ],
  "INTRODUCCION": [
    {"texto": "Párrafo 1 (Antecedentes históricos y evolución conceptual del campo, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Estado actual, convergencia tecnológica y relevancia multidisciplinaria, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 3 (Brechas identificadas en la literatura y estructura del artículo, ~140 palabras)", "fuente_url": "URL"}
  ],
  "ESTADO_DEL_ARTE": [
    {"texto": "Párrafo 1 (Primera corriente o enfoque predominante en la literatura revisada, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Segunda corriente o avances metodológicos complementarios, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 3 (Comparativa crítica y síntesis entre los distintos autores y estudios, ~140 palabras)", "fuente_url": "URL"}
  ]
}`,
  `{
  "MARCO_TEORICO_Y_TECNOLOGIAS": [
    {"texto": "Párrafo 1 (Fundamentos teóricos, modelos o arquitecturas centrales, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Infraestructura tecnológica, instrumentos, sensores o conjuntos de datos, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 3 (Procesamiento, integración sistémica y validación técnica, ~140 palabras)", "fuente_url": "URL"}
  ],
  "ANALISIS_Y_APLICACIONES": [
    {"texto": "Párrafo 1 (Implementaciones prácticas y casos de uso documentados en las fuentes, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Impacto operativo, social o industrial reportado en la literatura, ~140 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 3 (Evaluación crítica del desempeño y factores condicionantes en entornos reales, ~140 palabras)", "fuente_url": "URL"}
  ],
  "LIMITACIONES_Y_DESAFIOS": [
    {"texto": "Párrafo 1 (Barreras técnicas, metodológicas o de escalabilidad identificadas, ~130 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Desafíos éticos, regulatorios, económicos o de adopción humana, ~130 palabras)", "fuente_url": "URL"}
  ],
  "CONCLUSIONES": [
    {"texto": "Párrafo 1 (Síntesis integral de los hallazgos y respuesta al objetivo del estudio, ~130 palabras)", "fuente_url": "URL"},
    {"texto": "Párrafo 2 (Recomendaciones y líneas futuras de investigación científica, ~130 palabras)", "fuente_url": "URL"}
  ]
}`,
];

// Las fuentes vuelven desde el navegador entre un paso y otro.
function leerFuentes(valor: unknown): FuenteCientifica[] {
  if (!Array.isArray(valor)) return [];
  return valor
    .slice(0, 20)
    .map((f) => ({
      origen: String(f?.origen ?? "").slice(0, 200),
      titulo: String(f?.titulo ?? "").slice(0, 300),
      url: String(f?.url ?? "").slice(0, 500),
      resumen: String(f?.resumen ?? "").slice(0, 1800),
    }))
    .filter((f) => /^https?:\/\//.test(f.url) && f.resumen);
}

const error = (mensaje: string, status: number, esperar?: number) =>
  NextResponse.json({ error: mensaje, esperar }, { status });

// El artículo se genera en peticiones separadas (buscar fuentes y redactar cada
// parte). Si Groq pide esperar, se responde con `esperar` y es el navegador
// quien hace la pausa: ninguna petición queda abierta esperando cupo.
export async function POST(request: Request) {
  try {
    // El proxy no cubre /api: la sesión y el permiso se exigen aquí.
    const usuario = await usuarioActual();
    if (!usuario) return error("Debes iniciar sesión.", 401);
    if (!tienePermiso(usuario.rol, "gestionar_contenido")) {
      return error("No tienes permiso para generar artículos.", 403);
    }

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return error(
        "Falta configurar la variable de entorno GROQ_API_KEY en el servidor.",
        500,
      );
    }

    const cuerpo = await request.json().catch(() => null);

    if (cuerpo?.paso === "redactar") {
      const tema = String(cuerpo.tema_limpio ?? "").trim().slice(0, 500);
      const fuentes = leerFuentes(cuerpo.fuentes);
      const parte = Number(cuerpo.parte);
      const esquema = ESQUEMAS[parte];
      if (!tema || !fuentes.length || !esquema) {
        return error("Solicitud no válida.", 400);
      }

      const { json, esperar } = await llamarBloqueGroq(
        tema,
        fuentesDeParte(fuentes, parte),
        esquema,
        apiKey,
      );
      const filas = Object.entries(json).flatMap(([seccion, items]) =>
        (Array.isArray(items) ? items : [items]).map((item) => ({
          seccion,
          texto: item?.texto || "",
          fuente_url: item?.fuente_url || fuentes[0].url,
          aprobado: false,
          estado_revision: "Pendiente de revisión",
        })),
      );
      return NextResponse.json({
        filas,
        esperar,
      });
    }

    const prompt =
      typeof cuerpo?.prompt === "string"
        ? cuerpo.prompt.trim().slice(0, 2000)
        : "";
    if (!prompt) return error("Debes ingresar un tema de investigación.", 400);

    const { tema_limpio, keywords_en } = await interpretarPromptUsuario(
      prompt,
      apiKey,
    );
    const fuentes = await recopilarFuentesVariadas(keywords_en);
    if (fuentes.length === 0) {
      return error(
        "No se encontraron fuentes académicas suficientes para este tema. Intenta reformular la consulta.",
        404,
      );
    }

    return NextResponse.json({
      tema_limpio,
      keywords_en,
      total_fuentes: fuentes.length,
      fuentes,
      partes: ESQUEMAS.length,
    });
  } catch (fallo) {
    if (fallo instanceof ErrorGroq) {
      return error(fallo.message, fallo.status, fallo.esperar);
    }
    console.error("Error al generar el artículo", fallo);
    return error("Error interno al generar el artículo.", 500);
  }
}
