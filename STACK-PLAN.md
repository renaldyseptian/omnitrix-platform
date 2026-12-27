# AMD OMNITRIX — Software Stack Plan

Target: platform sovereign-AI yang enterprise-ready, berjalan di VM
`omnitrix-dashboard` (192.168.1.25, LXD project `Omnitrix`, 6 vCPU / **12 GiB** / 100 GB).

---

## 1. Arsitektur

```
                         ┌──────────────────────────────────────────┐
  operator (browser) ───▶│  Traefik  :80 / :443                      │  edge gateway
                         │  TLS, host routing, rate-limit, headers   │
                         └───────────────┬──────────────────────────┘
                                         │
                         ┌───────────────▼──────────────┐
                         │  web   (Next.js 15)          │  UI + BFF
                         │  React 19 · TS · Tailwind 4  │  :3000 internal
                         └───────────────┬──────────────┘
                                         │  server-to-server, JWT
                         ┌───────────────▼──────────────┐
                         │  api   (Fastify 5, TS)       │  control API
                         │  auth · RBAC · orchestration │  :8080 internal
                         └───┬────────┬────────┬────────┘
                             │        │        │
              ┌──────────────▼┐  ┌────▼─────┐  ┌▼──────────────────┐
              │ postgres 16   │  │ LiteLLM  │  │ LXD API / Prom    │
              │ platform DB   │  │ .20:4000 │  │ 4 node + :9090    │
              └───────────────┘  └──────────┘  └───────────────────┘
```

Dua lapis berbeda peran, dan itu disengaja:

- **Traefik** = *API gateway* sebenarnya: terminasi TLS, routing per host, rate-limit,
  header keamanan, satu titik masuk. Tidak berisi logika bisnis.
- **api (Fastify)** = *control API*: RBAC, orkestrasi LXD, agregasi spend LiteLLM,
  audit. Ini yang boleh menyentuh kredensial.

Next.js **tidak** memegang kredensial gateway. Ia memanggil `api` lewat jaringan
internal Docker, bukan langsung ke LiteLLM.

---

## 2. Komponen & versi

| Lapis | Teknologi | Versi | Alasan |
|---|---|---|---|
| Edge | Traefik | v3.2 | Routing + TLS otomatis, label Docker, tanpa config statis |
| Web | Next.js | 15 (App Router) | SSR + BFF; satu bahasa dengan UI |
| UI | React | 19 | Server Components |
| Bahasa | TypeScript | 5.6 | Ketat, `strict: true` |
| Styling | Tailwind CSS | 4 | Token LXD UI langsung sebagai CSS vars |
| Komponen | Radix primitives + CSS sendiri | — | Aksesibel tanpa vendor lock-in |
| Control API | Fastify | 5 | Ringan (~35 MB RSS), skema validasi JSON |
| ORM | Drizzle | terbaru | Migrasi SQL eksplisit, tipe dari skema |
| DB | PostgreSQL | 16 | Sudah terbukti di host ini |
| Auth | JWT (jose) + argon2 | — | Tanpa layanan eksternal (air-gap friendly) |
| Chart | Recharts / SVG tangan | — | SVG tangan untuk sparkline, Recharts untuk time-series |
| Metrik | Prometheus + Grafana | 3.1 / 13.4 | Sudah berjalan, jangan diganti |

Tidak dipakai, dan alasannya: Prisma (mesin query berat di RAM kecil),
Redis (belum perlu; rate-limit di Traefik), Kubernetes (satu VM).

---

## 3. Port & jaringan

| Komponen | Port host | Eksposur |
|---|---|---|
| Traefik | 80, 8443 | LAN |
| web (Next.js) | — | hanya jaringan docker `omnitrix` |
| api (Fastify) | — | hanya jaringan docker `omnitrix` |
| postgres | 5433 → 5432 | hanya docker network |
| Grafana | 3000 | sudah ada, tetap |
| Prometheus | 9090 | sudah ada, tetap |

Postgres container **tidak** menabrak Postgres natif di `localhost:5432`; ia
memakai `5433` di host (untuk debugging) dan `postgres:5432` di dalam jaringan.

---

## 4. Anggaran memori (VM 12 GiB)

| Proses | Perkiraan RSS |
|---|---|
| Grafana (ada) | 330 MB |
| Prometheus (ada) | 130 MB |
| postgres container | 180 MB |
| api (Fastify) | 120 MB |
| web (Next.js standalone) | 380 MB |
| Traefik | 60 MB |
| sisa untuk OS + page cache + build | ~10 GB |

Build Next.js butuh 2–3 GB puncak. Karena itu `NODE_OPTIONS=--max-old-space-size=3072`
diset di tahap build, dan build dijalankan saat Grafana/Prometheus idle.

---

## 5. Struktur repo

```
platform/
├── docker-compose.yml
├── .env.example
├── Makefile
├── traefik/
│   └── dynamic.yml
├── db/
│   ├── drizzle.config.ts
│   ├── schema.ts
│   └── migrations/
├── api/
│   ├── Dockerfile
│   ├── package.json
│   └── src/
│       ├── server.ts
│       ├── auth/          # jwt, argon2, rbac
│       ├── routes/        # fleet, tokens, keys, users, audit, deploy
│       └── clients/       # litellm, lxd, prometheus
└── web/
    ├── Dockerfile
    ├── package.json
    ├── tailwind.config.ts
    └── src/
        ├── app/
        └── components/
```

---

## 6. Keputusan yang perlu diingat

**Postgres di container, bukan natif.** Database natif `omnitrix` dipakai
`omnitrix-api` lama. Platform baru memakai database sendiri
(`omnitrix_platform`) di container, supaya bisa dibuang tanpa menyentuh yang lain.

**JWT, bukan sesi di database.** Sesi DB menambah satu query per request dan satu
tabel yang harus dipangkas. JWT pendek (15 menit) + refresh token di cookie
`HttpOnly` cukup untuk satu tenant.

**RBAC dari LiteLLM, cache 60 detik.** Peran dibaca dari `/user/info` LiteLLM dan
di-cache di `api`, bukan disimpan sebagai sumber kebenaran. Kalau LiteLLM tidak
tersedia, `api` memakai cache terakhir dan menandai UI "peran mungkin usang".

**Audit ke tabel append-only + ekspor JSONL.** Tabel `audit_events` hanya
`INSERT`; tidak ada `UPDATE`/`DELETE` dari aplikasi. Ekspor harian ke
`/var/lib/omnitrix/audit/*.jsonl`.

---

## 7. Urutan kerja

1. Traefik + jaringan + Postgres container (fondasi)
2. Skema DB + migrasi + seed
3. Control API: auth, RBAC, fleet, tokens
4. Web: shell LXD UI + layar utama
5. Deploy model + keys + users + audit
6. Sovereign posture (residency map, pilar)
7. Verifikasi end-to-end dari browser
