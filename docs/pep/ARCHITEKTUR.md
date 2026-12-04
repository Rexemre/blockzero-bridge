# wPEP-Brücke (Wrapped Pepecoin auf BSC): Architektur

Stand 2026-12-04, Zweig `feature/wpep`. Entscheid Marlon 04.12.2026: bauen, als Erweiterung der BLOZ-Bridge-Infrastruktur
(Vorlage: Planungsbericht Task 20261204-132515-5813).

## Grundsatz: verwahrt, nicht trustless (Geld-Regel G10)

Block Zero verwahrt das native PEP. 1 wPEP ist durch 1 PEP in den Wallets von Block Zero gedeckt; das erzwingt kein
Vertrag. Öffentliche Texte sagen genau das: «custodial, held by Block Zero, reserve publicly verifiable». Nie «trustless»,
«decentralized bridge» oder Ähnliches. Kein offizieller Pepecoin-Token; Verwechslung mit dem ERC-20 «PEPE» aktiv
vermeiden (Name «Wrapped PEP (Pepecoin)», Logo/Text mit Pepecoin-Bezug, Hinweis auf der Seite).

## Bausteine

| Teil | Ort | Stand |
|---|---|---|
| Pepecoin-Knoten v1.1.0 (Dogecoin-1.14-Linie), `txindex=1`, `listen=0`, RPC nur 127.0.0.1:33873 | mailcow-VPS, systemd `pepecoind`, Datadir `/opt/pepecoin/data` | läuft seit 04.12., synchronisiert |
| Verträge `WPEP`, `PepWrapClaim`, `PepBridge` | `contracts/pep/`, eigenes Hardhat-Projekt `hardhat.pep.config.ts` (Cancun) | deployt BSC 56 am 04.12.2026 (`deployments.pep.json`), Admin übergangsweise EOA |
| Relayer `wpep-relayer` (eigener Dienst + eigene SQLite, NICHT im BLOZ-Dienst) | `pep-relayer/` | fertig (API `docs/pep/API.md`), VPS `/opt/wpep-relayer`, systemd `wpep-relayer`, Modus preview |
| Web (Wrap/Unwrap-Seite, Reserve-Nachweis) | `web/pep/`, Vorschau bridge.bloz.org/pep-preview/ | live als Vorschau |
| Überwachung (pep-health analog bridge-health) | `deploy/pep/pep-health.py`, Timer 5 min | läuft |

## Ablauf

**Hin (PEP → wPEP):**
1. Nutzer verbindet EVM-Wallet, bekommt eine eigene PEP-Einzahladresse (`getnewaddress "wpep-dep-<evm>"`, Zuordnung in
   `deposit_addresses`). PEP kennt kein Memo, darum Adresse je Nutzer.
2. `DepositWatcher` liest `listsinceblock(cursor, 60)`. Cursor = nur der zurückgegebene `lastblock` (Lehre aus dem
   BLOZ-Cursor-Vorfall Aug 2026), unbestätigte Einzahlungen kommen so beim nächsten Lauf wieder.
3. Ab 60 Bestätigungen (~1 h; 1-Minuten-Blöcke, Merged Mining) Status `confirmed`, dann signiert `VoucherIssuer` einen
   EIP-712-Gutschein. Nutzer löst ihn selbst ein: `PepWrapClaim.claim(to, amount, pepTxid, vout, deadline, sig)`.
4. `wrapId = keccak256(pepTxid, vout)`: ein Einzahlungs-Output kann on-chain höchstens einmal prägen, auch wenn die
   Datenbank verloren geht oder der Signer-Schlüssel leakt.

**Zurück (wPEP → PEP):**
1. `PepBridge.unwrap(amount, pepAddress)` prüft die Zieladresse vollständig on-chain (base58check: Versionsbyte 56/22 +
   doppeltes SHA-256). Tippfehler wie bei BLOZ-Unwrap 24 und 43 («1» statt «l») scheitern, bevor etwas verbrannt wird.
   Gas ca. 118 000 inkl. Gebühr (gemessen im Test).
2. Gebühr an `feeRecipient`, Rest per `burnFrom` verbrannt, Ereignis `UnwrapRequested(id, user, netto, gebuehr, adresse)`.
   Relayer zahlt netto minus PEP-Netzgebühr aus der Hot-Wallet (Stufe 2/3).

**Sonderfälle (nie automatisch zurückzahlen, sondern prüfen):** `orphan` (Zahlung an Wallet-Adresse ohne Zuordnung),
`over_cap` (über `maxClaimAmount`), `reorged`, `reorg_after_voucher` (Alarm). Eigene Reserve-Auffüllungen nur an
Adressen mit Label `reserve-…` (Lehre aus der Orphan-Falle 22.10.2026).

## Gebühr (Marlon 04.12.2026)

0,8 % (80 bps) auf Wrap und Unwrap, zusätzlich zu den reinen Netzkosten (BNB-Gas zahlt der Nutzer selbst, die
PEP-Netzgebühr der Auszahlung wird vom Auszahlbetrag abgezogen). Umsetzung im gemeinsamen Vertragsteil `BridgeFee`:
- Wrap: Gutschein lautet auf den Brutto-Einzahlbetrag; `claim` prägt brutto minus 0,8 % an den Nutzer und 0,8 % an
  `feeRecipient`. Beispiel 100 PEP eingezahlt: 99,2 wPEP Nutzer, 0,8 wPEP Gebühr, Gesamtmenge 100 = Reserve 100.
- Unwrap: von 20 wPEP gehen 0,16 wPEP an `feeRecipient`, 19,84 werden verbrannt und als PEP ausgezahlt.
- Gebühr bleibt so immer 1:1 gedeckt (Reserve = totalSupply), die Einnahme ist on-chain sichtbar (Ereignisse
  `WrapClaimed(..., fee)`, `UnwrapRequested(..., fee, ...)`). Abrundung zugunsten des Nutzers.
- Änderung nur per Admin (= Timelock 48 h), harte Obergrenze 3 % im Vertrag. `feeRecipient` = Treasury-Safe.
- Gilt die Gebühr zum Zeitpunkt des Einlösens (Timelock 48 h < Gutschein-Gültigkeit 72 h: eine Änderung ist vorher
  öffentlich sichtbar).

## Sicherheitsarchitektur

**BSC-Seite**
- Admin aller drei Verträge = `TimelockController` (48 h), Vorschlagender/Ausführender = Safe-Multisig 2-von-3.
- `WPEP`: Admin hat KEIN `MINTER_ROLE` (anders als wBLOZ). Einziger Minter = `PepWrapClaim`, vergeben per Timelock.
- `PepWrapClaim`: Höchstbetrag je Gutschein + feste 24-h-Prägegrenze. Ein gestohlener Signer-Schlüssel kann rund um
  einen Fensterwechsel bis zur doppelten Tagesgrenze prägen (Grenze darum auf die Hälfte des tragbaren Verlusts
  setzen); Signer-Wechsel nur per Timelock.
- Pausieren sofort (Safe + Ops-Schlüssel, `PAUSER_ROLE`), Entpausieren nur per Admin/Timelock.

**PEP-Seite (Verwahrung)**
- Hot-Wallet = Knoten-Wallet auf dem VPS (Einzahladressen + Auszahlungs-Vorrat), vor Livegang `encryptwallet`.
  Obergrenze z.B. 10 % der Reserve.
- Kaltreserve = 2-von-3-P2SH-Multisig (`createmultisig`, Adresse beginnt mit «9»/«A»), Schlüssel getrennt: (1) PC
  `_privat` (DPAPI), (2) Tresor/offline bei Marlon, (3) macair. Überschuss wandert regelmässig von hot nach kalt;
  Nachfüllen aus kalt braucht 2 Unterschriften (`signrawtransaction` je Schlüssel, `pepecoin-tx`).
- Kaltadresse als watch-only (`importaddress`) im Knoten, damit Reserve = hot + kalt automatisch messbar ist.

**Prüfspur**
- `audit_log` in der Relayer-DB ist per Trigger append-only (kein UPDATE/DELETE).
- Jede Statusänderung, jeder Gutschein, jede Auszahlung landet dort; später täglicher Export + Reserve-Nachweis
  (`reserve ≥ totalSupply`) öffentlich auf der Seite.

## Bekannte Grenzen
- Kein Audit der Verträge (vor Mainnet: mindestens unabhängiger Prüf-Agent + öffentliche Verifizierung auf BscScan).
- Dogecoin-1.14-Wallet kennt keine Labels im neuen Sinn: Label = «account» (veraltet, funktioniert in v1.1.0).
- GPG-Signatur des Pepecoin-Releases nicht geprüft, nur SHA-256 gegen `SHA256SUMS.asc` (stimmt überein).
- Liquidität (PancakeSwap-Pool) ist Geld und braucht Marlons Ja; ohne Pool ist wPEP nur bridge-intern nutzbar.
