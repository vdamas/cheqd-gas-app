import { useEffect, useState } from "react";

const ENDPOINT = "https://explorer-gql.cheqd.io/v1/graphql";
const LIMIT = 100;
const GAS_BUFFER = 0.2;
const CACHE_KEY = "cheqd-gas-report-cache-v1";
const CACHE_TTL_MS = 10 * 60 * 1000;

const query = `
  query MessagesByTypes($types: _text = "{}", $limit: bigint = 100, $offset: bigint = 0) {
    messagesByTypes: messages_by_type(
      args: {types: $types, limit: $limit, offset: $offset}
    ) {
      transaction {
        gas_used
        gas_wanted
        fee
        messages
      }
    }
  }
`;

function percentile(values, p) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.ceil((sorted.length - 1) * p)];
}

function findMessageTypes(value, found = new Set()) {
  if (Array.isArray(value)) {
    value.forEach(item => findMessageTypes(item, found));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (
        ["type", "@type", "type_url", "typeUrl"].includes(key) &&
        typeof item === "string"
      ) {
        found.add(item);
      } else {
        findMessageTypes(item, found);
      }
    }
  }

  return [...found].sort();
}

function findFeeCoins(value, found = []) {
  if (Array.isArray(value)) {
    value.forEach(item => findFeeCoins(item, found));
  } else if (value && typeof value === "object") {
    if (value.denom != null && value.amount != null) {
      const amount = Number(value.amount);
      if (Number.isFinite(amount)) {
        found.push({ denom: String(value.denom), amount });
      }
    }

    Object.values(value).forEach(item => findFeeCoins(item, found));
  }

  return found;
}

function makeReport(transactions) {
  const groups = new Map();

  for (const tx of transactions) {
    const matchingTypes = findMessageTypes(tx.messages).filter(type => {
      const normalized = type.replace(/^\/+/, "");
      return (
	normalized.startsWith("cheqd") ||
        //normalized.startsWith("ibc") ||
	//normalized.startsWith("cosmos") ||
        normalized.startsWith("cosmos.bank") ||
        normalized.startsWith("cosmos.staking")
      );
    });

    for (const type of matchingTypes) {
      if (!groups.has(type)) {
        groups.set(type, {
          count: 0,
          gasWanted: [],
          fees: new Map()
        });
      }

      const group = groups.get(type);
      group.count++;
      group.gasWanted.push(Number(tx.gas_wanted));

      for (const coin of findFeeCoins(tx.fee)) {
        if (!group.fees.has(coin.denom)) {
          group.fees.set(coin.denom, []);
        }

        group.fees.get(coin.denom).push(coin.amount);
      }
    }
  }

  return [...groups.entries()]
    .map(([txType, group]) => {
      const p90GasWanted = percentile(group.gasWanted, 0.9);

      const recommendedFees = [...group.fees.entries()].map(
        ([denom, amounts]) => {
          const p90Fee = percentile(amounts, 0.9);
          return `${Math.ceil(p90Fee)} ${denom}`;
        }
      );

      return {
        txType,
        count: group.count,
        p90GasWanted,
        recommendedGasLimit:
          p90GasWanted == null
            ? null
            : Math.ceil(p90GasWanted * (1 + GAS_BUFFER)),
        recommendedFee: recommendedFees.length
          ? recommendedFees.join("; ")
          : "Fee format not recognized"
      };
    })
    .sort((a, b) => a.txType.localeCompare(b.txType));
}

export default function App() {
  const [report, setReport] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [cachedAt, setCachedAt] = useState(null);

  useEffect(() => {
    let cancelled = false;

    async function loadReport() {
      // Use a cached report if it is less than 10 minutes old.
      try {
        const cached = localStorage.getItem(CACHE_KEY);

        if (cached) {
          const parsed = JSON.parse(cached);
          const isFresh =
            Array.isArray(parsed.report) &&
            Date.now() - parsed.savedAt < CACHE_TTL_MS;

          if (isFresh) {
            if (!cancelled) {
              setReport(parsed.report);
              setCachedAt(parsed.savedAt);
              setLoading(false);
            }
            return;
          }

          localStorage.removeItem(CACHE_KEY);
        }
      } catch {
        // Ignore a malformed/unavailable cache and fetch fresh data.
      }

      try {
        const response = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([
            {
              operationName: "MessagesByTypes",
              variables: { types: "{}", limit: LIMIT, offset: 0 },
              query
            }
          ])
        });

        if (!response.ok) {
          throw new Error(`Explorer returned HTTP ${response.status}`);
        }

        let result = await response.json();
        if (Array.isArray(result)) result = result[0];

        if (result.errors?.length) {
          throw new Error(result.errors.map(item => item.message).join("; "));
        }

        const transactions = (result.data?.messagesByTypes ?? [])
          .map(item => item.transaction)
          .filter(Boolean);

        const freshReport = makeReport(transactions);
        const savedAt = Date.now();

        if (!cancelled) {
          setReport(freshReport);
          setCachedAt(savedAt);
        }

        try {
          localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({ savedAt, report: freshReport })
          );
        } catch {
          // The report still displays if local storage is unavailable/full.
        }
      } catch (err) {
        if (!cancelled) {
          setError(err.message || "Could not load the report.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadReport();

    return () => {
      cancelled = true;
    };
  }, []);

  function refreshReport() {
    return;
    localStorage.removeItem(CACHE_KEY);
    window.location.reload();
  }

  return (
    <main
      style={{
        maxWidth: 1100,
        margin: "40px auto",
        padding: 20,
        fontFamily: "Arial, sans-serif"
      }}
    >
      <h1>cheqd Mainnet Gas &amp; Fee Estimates</h1>
      <p>
        Based on up to {LIMIT} transactions. Recommended gas includes a{" "}
        {GAS_BUFFER * 100}% buffer over P90 gas wanted.
      </p>

      {loading && <p>Loading transactions…</p>}

      {error && (
        <p style={{ color: "crimson" }}>
          Could not load data: {error}. If the browser reports a CORS error,
          the request needs to go through a server-side proxy.
        </p>
      )}

      {!loading && !error && (
        <>
          <p>
            {cachedAt
              ? `Report cached at ${new Date(cachedAt).toLocaleTimeString()}.`
              : ""}
            {" "}
            <button onClick={refreshReport} style={{ display: "none" }}>Refresh now</button>
          </p>

          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  {[
                    "Transaction type",
                    "Count",
                    "P90 gas wanted",
                    "Recommended gas limit",
                    "Recommended fee"
                  ].map(label => (
                    <th
                      key={label}
                      style={{
                        textAlign: "left",
                        borderBottom: "2px solid #aaa",
                        padding: 10
                      }}
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {report.map(row => (
                  <tr key={row.txType}>
                    <td style={{ borderBottom: "1px solid #ddd", padding: 10 }}>
                      {row.txType}
                    </td>
                    <td style={{ borderBottom: "1px solid #ddd", padding: 10 }}>
                      {row.count}
                    </td>
                    <td style={{ borderBottom: "1px solid #ddd", padding: 10 }}>
                      {row.p90GasWanted ?? "—"}
                    </td>
                    <td style={{ borderBottom: "1px solid #ddd", padding: 10 }}>
                      {row.recommendedGasLimit ?? "—"}
                    </td>
                    <td style={{ borderBottom: "1px solid #ddd", padding: 10 }}>
                      {row.recommendedFee}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p style={{ color: "#555", fontSize: 13 }}>
            Estimates reflect observed transactions and do not guarantee
            transaction acceptance. The cache is per browser and expires after
            10 minutes.
          </p>
        </>
      )}
    </main>
  );
}
