// Sparse concept vectors for local code search. Identifiers, comments and
// implementation terms share a vocabulary. No service, model or source upload.
const groups = [
  "auth autenticazione autentica autenticare login signin accesso authorize authentication authenticate credentials credenziali",
  "password passwd passphrase segreto secret",
  "encrypt encryption cifrare cifratura crypto decrypt",
  "utente utenti user users account profilo profile",
  "ricerca ricerche cercare cerca trovare trova search find lookup query match matches",
  "scrivere scrittura salva salvare write store save persist persistence memorizzare",
  "lettura legge leggere leggi leggono reads read load carica caricare fetch",
  "rimuove rimuovere cancella cancellare elimina eliminare delete remove clear unlink purge",
  "cache cached caching memoize memoized memoization",
  "scadenza scaduto expiry expire expiration invalidate ttl timeout",
  "error errors exception failure fail failed errore errori eccezione eccezioni fallimento",
  "file files filesystem path percorso percorsi cartella directory folder",
  "prezzo costo cost costs pricing price rate prezzi tariffa tariffe",
  "calcolo calcola calcolare compute calculate calculator count conta conteggio somma sum",
  "risparmio risparmi risparmia saved saving savings saver",
  "token tokens tokenizer tokenizzazione",
  "database dati db sql postgres mysql sqlite storage",
  "configura impostazioni configurazione settings config configuration options",
  "validazione validare verifica verificare validate verify check validation controllo controlla",
  "modifica modificare aggiornare cambia update edit replace change patch",
  "confronto modifiche differenze diff delta changes compare",
  "riassunto sintesi riepilogo summary summarize skeleton outline",
  "compressione comprime comprimere ridurre compact compress compression truncate truncation",
  "rete richiesta richieste network request http api endpoint",
  "messaggio messaggi message messages chat conversazione transcript",
  "session sessioni sessione sessions",
  "pagamento pagamenti payment payments checkout charge",
  "fattura fatture invoice invoices billing",
  "immagine immagini image images picture pictures",
  "invio inviare invia send dispatch deliver",
  "email posta mail",
  "prova test tests testing",
  "esegue eseguire esecuzione run exec execute command comando comandi",
  "log logs logging registro trace",
  "indice indici index indexing indexed",
  "dipendenze dipendenza dependency dependencies imports import importers",
];
const concepts = new Map();
for (const group of groups) {
  const words = group.split(" ");
  for (const word of words) if (!concepts.has(word)) concepts.set(word, words[0]);
}
const stop = new Set("the and that for from where this what how which function class return with come dove viene vengono gestisce gestito metodo funzione funzioni classe codice nel nella degli del della delle dei con che una per gli sono alla".split(" "));
function vector(source) {
  const v = new Set();
  const words = source.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
  for (const word of words) {
    if (word.length < 2 || stop.has(word)) continue;
    v.add(concepts.get(word) ?? word);
  }
  return v;
}

export function semanticRank(query) {
  const wanted = vector(query);
  return (name, header, body) => {
    const title = vector(name), signature = vector(header), terms = vector(body);
    let score = 0, coverage = 0;
    for (const term of wanted) {
      const weight = title.has(term) ? 6 : signature.has(term) ? 3 : terms.has(term) ? 1 : 0;
      if (weight) coverage++;
      score += weight;
    }
    if (!score) return 0;
    return score * coverage / (1 + Math.log1p(terms.size) / 8);
  };
}
