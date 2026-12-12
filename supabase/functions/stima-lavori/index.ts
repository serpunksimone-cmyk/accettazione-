// Stima dei lavori e dei tempi per una scheda di accettazione, e suggerimento di voci per il tempario.
// Modo "lavori" (default): { u, p, id, testo } -> { ai, lavori:[{titolo,tipo,minuti,esterno,nota,fonte}], avviso? }
// Modo "tempario":          { u, p, mode:"tempario", motore, modello? } -> { ai, voci:[{lavoro,minuti,nota}], avviso? }
// u/p = utente e PIN dell'accettazione. La chiave Anthropic sta SOLO nel secret ANTHROPIC_API_KEY di Supabase.
// Oltre al tempario, la stima usa i tempi REALI misurati dal timbratore (RPC acc_tempi_reali).

const TIPI = ["Tagliando", "Freni", "Diagnosi", "Gomme", "Frizione", "Distribuzione", "Sospensioni", "Altro"];
const MODEL = Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

type Lav = { titolo: string; tipo: string; minuti: number | null; esterno: string | null; nota: string | null; fonte: string };
type Temp = { motore: string; motore_key: string; lavoro: string; minuti: number; esterno: string | null; note: string | null };
type Reali = { tipi: { tipo: string; n: number; med: number; p75: number }[]; modelli: { tipo: string; modello: string; n: number; med: number; p75: number }[] };

const key = (t: unknown) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

async function rpc(fn: string, args: unknown) {
  const url = Deno.env.get("SUPABASE_URL")!, anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: anon, Authorization: `Bearer ${anon}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.message || `Errore ${r.status}`);
  return j;
}

function tipoDa(t: string): string {
  const s = t.toLowerCase();
  if (/tagliand/.test(s)) return "Tagliando";
  if (/diagnos|ricerca guast|perdit|rumor|spia|non parte|vibraz|fumo|strappa|cigol/.test(s)) return "Diagnosi";
  if (/fren|pastigl|disch|pinz/.test(s)) return "Freni";
  if (/gomm|pneumat|equilibr|convergen/.test(s)) return "Gomme";
  if (/frizion|volano/.test(s)) return "Frizione";
  if (/distribuz|cinghia|catena/.test(s)) return "Distribuzione";
  if (/ammortizz|sospens|braccett|silent|testin/.test(s)) return "Sospensioni";
  return "Altro";
}

// Trova nel tempario la voce per questo motore (o valida per tutti) che corrisponde al lavoro
function cercaTempario(titolo: string, motore: string, temp: Temp[]): Temp | null {
  const tk = key(titolo), mk = key(motore);
  let best: Temp | null = null, bestScore = 0;
  for (const t of temp) {
    const lk = key(t.lavoro);
    if (!lk || !(tk.includes(lk) || lk.includes(tk))) continue;
    let sc = 0;
    if (t.motore_key === "*") sc = 1;
    else if (mk && (mk.includes(t.motore_key) || t.motore_key.includes(mk))) sc = 2;
    else continue;
    if (sc > bestScore) { best = t; bestScore = sc; }
  }
  return best;
}

function senzaAI(testo: string, motore: string, temp: Temp[]): Lav[] {
  return testo.split(/[\n;,]+|\s+poi\s+/i).map((x) => x.trim()).filter((x) => x.length > 2).slice(0, 20).map((pezzo) => {
    const titolo = pezzo.charAt(0).toUpperCase() + pezzo.slice(1);
    const tipo = tipoDa(pezzo);
    const t = cercaTempario(titolo, motore, temp);
    let minuti: number | null = t ? t.minuti : null, fonte = t ? "tempario" : "manuale";
    if (!t && tipo === "Diagnosi") { minuti = 180; fonte = "fisso"; }
    if (!t && tipo === "Tagliando") { minuti = 120; fonte = "fisso"; }
    if (t && t.motore_key === "*") fonte = "fisso";
    return { titolo, tipo, minuti, esterno: t?.esterno ?? null, nota: t?.note ?? null, fonte };
  });
}

function testoReali(r: Reali | null, auto: string): string {
  if (!r || (!r.tipi?.length && !r.modelli?.length)) return "(non disponibili)";
  const t = (r.tipi || []).map((x) => `- ${x.tipo}: mediana ${x.med} min, 75° percentile ${x.p75} min (su ${x.n} lavori)`).join("\n");
  const ak = key(auto);
  const m = (r.modelli || []).filter((x) => ak && (key(x.modello).includes(ak) || ak.includes(key(x.modello)))).map((x) => `- ${x.tipo} su ${x.modello}: mediana ${x.med} min, 75° percentile ${x.p75} min (su ${x.n} lavori)`).join("\n");
  return `Per tipo di lavoro (tutte le auto):\n${t}${m ? `\nPer questa auto:\n${m}` : ""}`;
}

const SISTEMA = `Sei il capofficina di S.D.Garage, officina meccanica a Terracina. Trasformi le richieste del cliente o la dettatura del titolare in un elenco di lavori per i meccanici, ognuno con il tempo massimo di manodopera in minuti.

Regole, in quest'ordine:
1. Il TEMPARIO DELL'OFFICINA viene prima di tutto: se un lavoro corrisponde a una voce per lo stesso motore (anche scritto in modo diverso, es. "1.3 mjt" = "1.3 Multijet"), usa esattamente quel tempo, quel lavoro esterno e metti fonte "tempario".
2. Tempi fissi validi per tutte le auto: Tagliando completo = 120 minuti; Diagnosi (qualsiasi ricerca guasto: elettronica, meccanica, perdite, rumori, spie) = 180 minuti. Fonte "fisso".
3. Se la richiesta descrive un sintomo senza dire cosa sostituire (es. "fa rumore davanti", "perde acqua", "spia motore accesa"), NON inventare il ricambio: proponi una voce "Diagnosi: <sintomo>" di tipo Diagnosi.
4. Per gli altri lavori stima un tempo realistico di manodopera per QUEL motore e QUELLA auto, ragionando su cosa va smontato. È un tempo massimo per un meccanico esperto. Fonte "stima".
5. TEMPI REALI MISURATI IN OFFICINA: se per lo stesso tipo di lavoro (meglio ancora per la stessa auto) ci sono tempi reali, la tua stima deve stare tra la mediana e il 75° percentile di quei tempi, salvo che il lavoro richiesto sia chiaramente più grande o più piccolo del lavoro tipico di quel tipo (allora spiegalo nella nota). Non stimare mai molto sopra il 75° percentile senza motivo e non stare sotto la mediana: i meccanici di questa officina sono quelli misurati.
6. I lavori fatti fuori officina (rettifica testata, revisione iniettori presso centro esterno, ecc.) NON contano nel tempo: mettili nel campo "esterno" del lavoro a cui si riferiscono.
7. Non aggiungere lavori che nessuno ha chiesto. Puoi solo mettere nella "nota" materiali o controlli da non dimenticare (guarnizioni, liquidi, rigenerazione FAP...).
8. Titoli brevi e chiari in italiano, come li scriverebbe un meccanico. Tipo: uno tra ${TIPI.join(", ")}.`;

const TOOL = {
  name: "proponi_lavori",
  description: "Restituisce l'elenco dei lavori con tempo massimo in minuti.",
  input_schema: {
    type: "object",
    properties: {
      lavori: {
        type: "array",
        items: {
          type: "object",
          properties: {
            titolo: { type: "string" },
            tipo: { type: "string", enum: TIPI },
            minuti: { type: "integer", minimum: 5, maximum: 6000 },
            esterno: { type: ["string", "null"] },
            nota: { type: ["string", "null"] },
            fonte: { type: "string", enum: ["tempario", "fisso", "stima"] },
          },
          required: ["titolo", "tipo", "minuti", "fonte"],
        },
      },
    },
    required: ["lavori"],
  },
};

async function anthropic(apiKey: string, system: string, tool: unknown, toolName: string, msg: string, maxTokens: number) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL, max_tokens: maxTokens, system, tools: [tool],
      tool_choice: { type: "tool", name: toolName }, messages: [{ role: "user", content: msg }],
    }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.error?.message || `Servizio AI: errore ${r.status}`);
  const use = (j?.content || []).find((c: { type: string }) => c.type === "tool_use");
  if (!use?.input) throw new Error("Risposta AI non valida");
  return use.input as Record<string, unknown>;
}

async function conAI(apiKey: string, s: Record<string, unknown>, testo: string, temp: Temp[], reali: Reali | null): Promise<Lav[]> {
  const auto = [s.marca, s.modello].filter(Boolean).join(" ") || "non indicata";
  const tab = temp.map((t) => `- Motore: ${t.motore_key === "*" ? "tutti" : t.motore} | ${t.lavoro} | ${t.minuti} min${t.esterno ? ` | esterno: ${t.esterno}` : ""}${t.note ? ` | ${t.note}` : ""}`).join("\n");
  const msg = `TEMPARIO DELL'OFFICINA:\n${tab || "(vuoto)"}\n\nTEMPI REALI MISURATI IN OFFICINA (dai timbratori dei meccanici):\n${testoReali(reali, auto)}\n\nAUTO: ${auto}\nMOTORE: ${s.motore || "non indicato"}\nKM: ${s.km ?? "non indicati"}\n\nLAVORI DA PREPARARE:\n${testo}`;
  const inp = await anthropic(apiKey, SISTEMA, TOOL, "proponi_lavori", msg, 2000);
  const lav = inp.lavori;
  if (!Array.isArray(lav)) throw new Error("Risposta AI non valida");
  return lav.slice(0, 20).map((x: Record<string, unknown>) => ({
    titolo: String(x.titolo || "").slice(0, 160),
    tipo: TIPI.includes(String(x.tipo)) ? String(x.tipo) : "Altro",
    minuti: Number.isFinite(Number(x.minuti)) ? Math.max(5, Math.min(6000, Math.round(Number(x.minuti)))) : null,
    esterno: x.esterno ? String(x.esterno).slice(0, 120) : null,
    nota: x.nota ? String(x.nota).slice(0, 400) : null,
    fonte: ["tempario", "fisso", "stima"].includes(String(x.fonte)) ? String(x.fonte) : "stima",
  })).filter((x: Lav) => x.titolo);
}

// ---- suggerimento di voci per il tempario di un motore ----
const SISTEMA_TEMP = `Sei il capofficina di S.D.Garage, officina meccanica a Terracina. Devi proporre le voci del TEMPARIO per un motore: i lavori di meccanica più richiesti su quel motore, ognuno con il tempo massimo di manodopera in minuti per un meccanico esperto, con il motore in vettura (come si lavora davvero in officina, non i tempi ottimistici da manuale).

Regole:
1. Proponi da 10 a 18 lavori realistici e frequenti per QUEL motore e le auto che lo montano (distribuzione, frizione, freni, sospensioni, turbina, iniettori, pompa acqua, cinghia servizi, EGR, FAP/DPF, ecc.). Non proporre Tagliando e Diagnosi: hanno già un tempo fisso.
2. NON ripetere le voci già presenti nel tempario per questo motore (te le passo nell'elenco).
3. Tieni conto dei TEMPI REALI misurati in officina per tipo di lavoro: servono a calibrare quanto sono veloci i meccanici.
4. Se un lavoro si fa fuori officina (es. rettifica testata) non contarlo nel tempo e scrivilo nella nota.
5. Titoli brevi in italiano come li scrive un meccanico. Nella nota metti cosa è compreso o da non dimenticare (guarnizioni, liquidi). Se non sei sicuro del tempo, scegli il valore più prudente e scrivi nella nota "da verificare sul portale".`;
const TOOL_TEMP = {
  name: "proponi_voci",
  description: "Elenco di voci di tempario con tempo massimo in minuti.",
  input_schema: {
    type: "object",
    properties: {
      voci: {
        type: "array",
        items: {
          type: "object",
          properties: { lavoro: { type: "string" }, minuti: { type: "integer", minimum: 5, maximum: 6000 }, nota: { type: ["string", "null"] } },
          required: ["lavoro", "minuti"],
        },
      },
    },
    required: ["voci"],
  },
};
async function vociAI(apiKey: string, motore: string, modello: string, temp: Temp[], reali: Reali | null) {
  const mk = key(motore);
  const gia = temp.filter((t) => t.motore_key !== "*" && mk && (mk.includes(t.motore_key) || t.motore_key.includes(mk))).map((t) => `- ${t.lavoro} (${t.minuti} min)`).join("\n");
  const msg = `MOTORE: ${motore}\nAUTO (se nota): ${modello || "non indicata"}\n\nVOCI GIÀ NEL TEMPARIO PER QUESTO MOTORE:\n${gia || "(nessuna)"}\n\nTEMPI REALI MISURATI IN OFFICINA:\n${testoReali(reali, modello)}`;
  const inp = await anthropic(apiKey, SISTEMA_TEMP, TOOL_TEMP, "proponi_voci", msg, 2500);
  if (!Array.isArray(inp.voci)) throw new Error("Risposta AI non valida");
  const visti = new Set(temp.filter((t) => t.motore_key !== "*" && mk && (mk.includes(t.motore_key) || t.motore_key.includes(mk))).map((t) => key(t.lavoro)));
  return (inp.voci as Record<string, unknown>[]).slice(0, 25).map((x) => ({
    lavoro: String(x.lavoro || "").slice(0, 160),
    minuti: Math.max(5, Math.min(6000, Math.round(Number(x.minuti) || 0))),
    nota: x.nota ? String(x.nota).slice(0, 300) : null,
  })).filter((x) => x.lavoro && x.minuti >= 5 && !visti.has(key(x.lavoro)));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return out({ error: "Metodo non consentito" }, 405);
  try {
    const b = await req.json();
    const u = Number(b?.u), p = String(b?.p ?? "");
    if (!Number.isInteger(u) || !p) return out({ error: "Richiesta non valida" }, 400);
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");

    if (b?.mode === "tempario") {
      if (u !== 0) return out({ error: "Solo il titolare" }, 403);
      const motore = String(b?.motore ?? "").trim().slice(0, 80), modello = String(b?.modello ?? "").trim().slice(0, 80);
      if (!motore) return out({ error: "Scrivi il motore" }, 400);
      const temp: Temp[] = await rpc("acc_tempario", { p_u: u, p_p: p });
      if (!apiKey) return out({ ai: false, voci: [], avviso: "AI non attiva: manca la chiave." });
      const reali: Reali | null = await rpc("acc_tempi_reali", { p_u: u, p_p: p }).catch(() => null);
      try {
        return out({ ai: true, voci: await vociAI(apiKey, motore, modello, temp, reali) });
      } catch (e) {
        return out({ ai: false, voci: [], avviso: `AI non riuscita (${(e as Error).message})` });
      }
    }

    const id = String(b?.id ?? "");
    const testo = String(b?.testo ?? "").trim().slice(0, 2000);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return out({ error: "Richiesta non valida" }, 400);
    if (!testo) return out({ error: "Scrivi o detta i lavori" }, 400);
    // controlla il PIN e legge scheda + tempario (stesse regole dell'app)
    const s = await rpc("acc_get", { p_u: u, p_p: p, p_id: id });
    const temp: Temp[] = await rpc("acc_tempario", { p_u: u, p_p: p });
    if (!apiKey) return out({ ai: false, lavori: senzaAI(testo, String(s.motore || ""), temp), avviso: "Stima AI non attiva: tempi solo dal tempario." });
    const reali: Reali | null = await rpc("acc_tempi_reali", { p_u: u, p_p: p }).catch(() => null);
    try {
      return out({ ai: true, lavori: await conAI(apiKey, s, testo, temp, reali) });
    } catch (e) {
      return out({ ai: false, lavori: senzaAI(testo, String(s.motore || ""), temp), avviso: `Stima AI non riuscita (${(e as Error).message}): tempi solo dal tempario.` });
    }
  } catch (e) {
    const m = (e as Error).message || "Errore";
    return out({ error: m }, /PIN/.test(m) ? 401 : 500);
  }
});
