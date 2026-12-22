"use client";

import { useEffect, useRef, useState } from "react";
import { truncate } from "@/lib/seo/site";
import { guardarArticuloGenerado, type EnfoqueRedaccion } from "./actions";

interface FilaArticulo {
  parrafo_id: number;
  seccion: string;
  texto: string;
  fuente_url: string;
  aprobado: boolean;
  estado_revision: string;
}

interface RespuestaGenerador {
  tema_limpio: string;
  keywords_en: string;
  total_fuentes: number;
  fuentes: { origen: string; titulo: string; url: string; resumen: string }[];
  filas: FilaArticulo[];
}

// Veces seguidas que se espera por el mismo paso antes de rendirse.
const MAX_ESPERAS = 6;

export function GeneradorClient() {
  const [prompt, setPrompt] = useState("");
  // Lo que se pidió para el resultado en pantalla (el campo puede cambiar luego).
  const [pedido, setPedido] = useState("");
  const [enfoque, setEnfoque] = useState<EnfoqueRedaccion>("divulgacion");
  const [cargando, setCargando] = useState(false);
  const [avance, setAvance] = useState("");
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guardado, setGuardado] = useState(false);
  const [mensajeGuardado, setMensajeGuardado] = useState<string | null>(null);
  const [resultado, setResultado] = useState<RespuestaGenerador | null>(null);

  // Al salir de la página se deja de pedir (y de gastar cupo).
  const activo = useRef(true);
  useEffect(() => {
    activo.current = true;
    return () => {
      activo.current = false;
    };
  }, []);

  async function pausar(segundos: number, etapa: string) {
    for (let quedan = segundos; quedan > 0 && activo.current; quedan--) {
      setAvance(
        `${etapa} Esperando cupo de la IA: continúa en ${quedan} s. No cierres esta página.`,
      );
      await new Promise((listo) => setTimeout(listo, 1000));
    }
  }

  // Repite el paso cuando el servidor pide esperar (límite por minuto de Groq).
  async function pedirPaso(cuerpo: object, etapa: string) {
    for (let esperas = 0; activo.current; esperas++) {
      setAvance(etapa);
      const res = await fetch("/api/generar-articulo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) return data;
      if (!data?.esperar || esperas >= MAX_ESPERAS) {
        throw new Error(data?.error || "Error al generar el artículo");
      }
      await pausar(data.esperar, etapa);
    }
    return null;
  }

  async function manejarEnvio(e: React.FormEvent) {
    e.preventDefault();
    if (!prompt.trim()) return;

    setCargando(true);
    setError(null);
    setMensajeGuardado(null);
    setGuardado(false);
    setResultado(null);

    try {
      const base = await pedirPaso(
        { paso: "fuentes", prompt },
        "Buscando fuentes académicas…",
      );
      if (!base) return;

      const filas: FilaArticulo[] = [];
      for (let parte = 0; parte < base.partes; parte++) {
        const etapa = `Redactando parte ${parte + 1} de ${base.partes}…`;
        const datos = await pedirPaso(
          {
            paso: "redactar",
            parte,
            tema_limpio: base.tema_limpio,
            fuentes: base.fuentes,
          },
          etapa,
        );
        if (!datos) return;
        filas.push(...datos.filas);
        if (parte + 1 < base.partes) {
          await pausar(
            datos.esperar,
            `Parte ${parte + 1} de ${base.partes} lista.`,
          );
        }
      }

      setResultado({
        ...base,
        filas: filas.map((fila, i) => ({ ...fila, parrafo_id: i + 1 })),
      });
      setPedido(prompt);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Error inesperado");
    } finally {
      setCargando(false);
      setAvance("");
    }
  }

  function alternarAprobacion(id: number) {
    if (!resultado) return;
    setResultado({
      ...resultado,
      filas: resultado.filas.map((fila) =>
        fila.parrafo_id === id
          ? {
              ...fila,
              aprobado: !fila.aprobado,
              estado_revision: !fila.aprobado
                ? "Aprobado"
                : "Pendiente de revisión",
            }
          : fila,
      ),
    });
  }

  async function manejarAnadirArticulo() {
    if (!resultado || guardando || guardado) return;

    setGuardando(true);
    setError(null);
    setMensajeGuardado(null);

    try {
      const textoDe = (seccion: string) =>
        resultado.filas.find((f) => f.seccion === seccion)?.texto.trim() ?? "";

      const filasSinTitulo = resultado.filas.filter(
        (f) => f.seccion !== "TITULO",
      );
      const filasAprobadas = filasSinTitulo.filter((f) => f.aprobado);
      const filasParaGuardar =
        filasAprobadas.length > 0 ? filasAprobadas : filasSinTitulo;

      const respuesta = await guardarArticuloGenerado({
        titulo: textoDe("TITULO") || resultado.tema_limpio,
        resumen: truncate(textoDe("RESUMEN"), 400),
        enfoque,
        pedido,
        // El título va en su propio campo: no se repite en el contenido.
        filas: filasParaGuardar,
        fuentes: resultado.fuentes,
      });
      if (respuesta.error) throw new Error(respuesta.error);

      setGuardado(true);
      setMensajeGuardado(
        "Artículo añadido. Lo encuentras en Contenido, como «Asistido por IA».",
      );
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : "Error al añadir el artículo",
      );
    } finally {
      setGuardando(false);
    }
  }

  const totalAprobados =
    resultado?.filas.filter((f) => f.seccion !== "TITULO" && f.aprobado)
      .length ?? 0;

  return (
    <div className="mx-auto max-w-6xl space-y-8 p-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">Generador NodoIA</h1>
        <p className="text-gray-600">
          Ingresa un tema para consultar fuentes y redactar un artículo claro,
          respaldado y accesible para público general o con enfoque técnico.
        </p>
      </header>

      <form onSubmit={manejarEnvio} className="flex flex-col gap-3 sm:flex-row">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Ej: cómo afecta la IA generativa al trabajo diario..."
          className="flex-1 rounded-lg border border-gray-300 px-4 py-3 text-base focus:ring-2 focus:ring-blue-600 focus:outline-none"
          disabled={cargando || guardando}
        />
        <select
          value={enfoque}
          onChange={(e) => setEnfoque(e.target.value as EnfoqueRedaccion)}
          disabled={cargando || guardando}
          aria-label="Enfoque del artículo"
          className="rounded-lg border border-gray-300 bg-white px-4 py-3 text-base focus:ring-2 focus:ring-blue-600 focus:outline-none"
        >
          <option value="divulgacion">Público general (divulgación)</option>
          <option value="tecnico">Técnico / académico</option>
        </select>
        <button
          type="submit"
          disabled={cargando || guardando || !prompt.trim()}
          className="rounded-lg bg-blue-600 px-6 py-3 font-medium text-white transition hover:bg-blue-700 disabled:bg-gray-400"
        >
          {cargando ? "Investigando y redactando..." : "Generar artículo"}
        </button>
      </form>

      <div role="status">
        {avance && (
          <p className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-blue-900">
            {avance}
          </p>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">
          {error}
        </div>
      )}

      {mensajeGuardado && (
        <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-green-800">
          {mensajeGuardado}
        </div>
      )}

      {resultado && (
        <section className="space-y-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <h2 className="text-xl font-semibold">Vista previa y revisión</h2>
              <p className="text-sm text-gray-500">
                {totalAprobados > 0
                  ? `Se guardarán ${totalAprobados} párrafo(s) aprobados.`
                  : "No marcaste párrafos aprobados: se guardarán todos los párrafos activos."}
              </p>
            </div>
            <button
              type="button"
              onClick={manejarAnadirArticulo}
              disabled={
                guardando ||
                guardado ||
                cargando ||
                resultado.filas.length === 0
              }
              className="self-start rounded-lg bg-emerald-600 px-5 py-2.5 font-medium text-white transition hover:bg-emerald-700 disabled:bg-gray-400 sm:self-auto"
            >
              {guardando
                ? "Añadiendo artículo..."
                : guardado
                  ? "Artículo añadido"
                  : "Añadir artículo"}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 rounded-lg border bg-gray-50 p-4 md:grid-cols-4">
            <div>
              <span className="text-xs font-semibold text-gray-500 uppercase">
                Tema interpretado
              </span>
              <p className="font-medium">{resultado.tema_limpio}</p>
            </div>
            <div>
              <span className="text-xs font-semibold text-gray-500 uppercase">
                Enfoque
              </span>
              <p className="font-medium">
                {enfoque === "divulgacion"
                  ? "Público general (divulgación)"
                  : "Técnico / académico"}
              </p>
            </div>
            <div>
              <span className="text-xs font-semibold text-gray-500 uppercase">
                Keywords (EN)
              </span>
              <p className="font-mono text-sm">{resultado.keywords_en}</p>
            </div>
            <div>
              <span className="text-xs font-semibold text-gray-500 uppercase">
                Métricas
              </span>
              <p className="font-medium">
                {resultado.filas.length} párrafos · {resultado.total_fuentes}{" "}
                fuentes únicas
              </p>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b bg-gray-100">
                <tr>
                  <th className="p-3 font-semibold">#</th>
                  <th className="p-3 font-semibold">Sección</th>
                  <th className="p-3 font-semibold">Texto generado</th>
                  <th className="p-3 font-semibold">Fuente</th>
                  <th className="p-3 font-semibold">Revisión</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {resultado.filas.map((fila) => (
                  <tr
                    key={fila.parrafo_id}
                    className="align-top hover:bg-gray-50"
                  >
                    <td className="p-3 font-mono text-gray-500">
                      {fila.parrafo_id}
                    </td>
                    <td className="p-3 font-semibold whitespace-nowrap">
                      {fila.seccion}
                    </td>
                    <td className="p-3 leading-relaxed">{fila.texto}</td>
                    <td className="p-3">
                      <a
                        href={fila.fuente_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="break-all text-blue-600 underline"
                      >
                        Ver fuente
                      </a>
                    </td>
                    <td className="p-3 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => alternarAprobacion(fila.parrafo_id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium ${
                          fila.aprobado
                            ? "bg-green-100 text-green-800"
                            : "bg-yellow-100 text-yellow-800"
                        }`}
                      >
                        {fila.estado_revision}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
