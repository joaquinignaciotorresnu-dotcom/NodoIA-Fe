// Pruebas de lógica del informe (PT-08 a PT-10). Ejecutar con: npx tsx tests/logica.test.mts
import { hashPassword, verifyPassword } from "../src/lib/auth/password.ts";
import { puedeTransicionar } from "../src/lib/content/workflow.ts";
import { tienePermiso, vistasPermitidas } from "../src/lib/auth/roles.ts";
import { coincide } from "../src/lib/content/buscar.ts";
import {
  armarContexto,
  caracteresParaFuentes,
  esperaParaSiguiente,
  fuentesDeParte,
  pedirJsonGroq,
} from "../src/lib/ai/groq.ts";

const resultados: [string, boolean][] = [];
const registrar = (nombre: string, ok: boolean) =>
  resultados.push([nombre, ok]);

const hash1 = await hashPassword("Clave-Segura-1");
const hash2 = await hashPassword("Clave-Segura-1");
registrar(
  "PT-08 hash scrypt con prefijo y sal distinta por usuario",
  hash1.startsWith("scrypt$") && hash1 !== hash2,
);
registrar(
  "PT-08 acepta la clave correcta",
  await verifyPassword("Clave-Segura-1", hash1),
);
registrar(
  "PT-08 rechaza la clave incorrecta",
  !(await verifyPassword("otra", hash1)),
);

registrar(
  "PT-09 borrador -> en_revision permitido",
  puedeTransicionar("borrador", "en_revision"),
);
registrar(
  "PT-09 borrador -> publicado bloqueado",
  !puedeTransicionar("borrador", "publicado"),
);
registrar(
  "PT-09 publicado no admite transiciones",
  !puedeTransicionar("publicado", "borrador"),
);

registrar(
  "PT-10 revisor no gestiona usuarios",
  !tienePermiso("revisor", "gestionar_usuarios"),
);
registrar(
  "PT-10 autor ve Contenido y Generador",
  vistasPermitidas("autor")
    .map((v) => v.label)
    .join() === "Contenido,Generador",
);
registrar(
  "PT-10 administrador ve 6 vistas",
  vistasPermitidas("administrador").length === 6,
);
registrar(
  "PT-10 revisor ve estados pero no gestiona contenido",
  tienePermiso("revisor", "ver_contenido") &&
    !tienePermiso("revisor", "gestionar_contenido"),
);
registrar("PT-11 búsqueda sin tildes", coincide("educacion", "La Educación"));
registrar(
  "PT-11 búsqueda con error de tipeo",
  coincide("inteligensia", "Inteligencia Artificial"),
);
registrar(
  "PT-11 no coincide con otra cosa",
  !coincide("minería", "Salud pública"),
);

const fuentes = Array.from({ length: 17 }, (_, i) => ({
  origen: "OpenAlex | Revista (2025)",
  titulo: "t".repeat(120),
  url: `https://doi.org/10.1000/${i}`,
  resumen: "r".repeat(1800),
}));
const maximo = caracteresParaFuentes(2800);
registrar(
  "PT-12 las fuentes de cada parte caben en el cupo",
  [0, 1].every(
    (p) => armarContexto(fuentesDeParte(fuentes, p), maximo).length <= maximo,
  ),
);
registrar(
  "PT-12 entre las dos partes se usan todas las fuentes",
  new Set([...fuentesDeParte(fuentes, 0), ...fuentesDeParte(fuentes, 1)])
    .size === fuentes.length,
);
const cupo = (quedan: string) =>
  esperaParaSiguiente(
    new Headers({
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-remaining-tokens": quedan,
    }),
  );
registrar(
  "PT-12 espera solo si falta cupo",
  cupo("8000") === 0 && cupo("1000") > 30 && cupo("0") <= 60,
);

const fetchReal = globalThis.fetch;
const errorCon = async (status: number, error: object, retryAfter = "") => {
  globalThis.fetch = async () =>
    Response.json(
      { error },
      { status, headers: retryAfter ? { "retry-after": retryAfter } : {} },
    );
  return pedirJsonGroq({}, "clave").then(
    () => null,
    (e) => e,
  );
};
const errorOriginal = console.error;
console.error = () => {};
registrar(
  "PT-12 límite por minuto: pide esperar lo que indica Groq",
  (await errorCon(429, { message: "tokens per minute (TPM)" }, "12.3"))
    .esperar === 14,
);
registrar(
  "PT-12 límite diario: no reintenta",
  (await errorCon(429, { message: "tokens per day (TPD)" }, "30")).esperar ===
    undefined,
);
registrar(
  "PT-12 clave inválida: no reintenta",
  (await errorCon(401, { message: "Invalid API Key" })).esperar === undefined,
);
globalThis.fetch = fetchReal;
console.error = errorOriginal;

for (const [nombre, ok] of resultados) {
  console.log(ok ? "OK  " : "FAIL", nombre);
}
if (resultados.some(([, ok]) => !ok)) process.exit(1);
