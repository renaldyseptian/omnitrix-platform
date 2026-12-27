import type { Metadata } from "next";
import { apiGet, type Team, type UserRow } from "@/lib/api";
import { fmtDate, fmtRelative } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Pill, Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Users & roles" };

const MATRIX = [
  { capability: "Lihat semua spend", roles: [true, true, false, false, false, false] },
  { capability: "Buat / hapus key siapa pun", roles: [true, false, false, false, false, false] },
  { capability: "Kelola user", roles: [true, false, true, false, false, false] },
  { capability: "Kelola team", roles: [true, false, true, false, false, false] },
  { capability: "Key milik sendiri", roles: [true, false, true, true, true, false] },
  { capability: "Lihat spend sendiri", roles: [true, true, true, true, true, true] },
  { capability: "Deploy model", roles: [true, false, false, false, false, false] },
];

const ROLE_HEAD = [
  "proxy_admin",
  "proxy_admin_viewer",
  "org_admin",
  "team_admin",
  "internal_user",
  "internal_user_viewer",
];

function roleTone(role: string): "ent" | "neutral" {
  return role.includes("admin") ? "ent" : "neutral";
}

export default async function UsersPage() {
  const [users, teams] = await Promise.all([
    apiGet<UserRow[]>("/api/users"),
    apiGet<Team[]>("/api/teams"),
  ]);

  const teamName = new Map<string, string>();
  if (teams.ok) {
    for (const team of teams.data) teamName.set(team.id, team.name);
  }

  return (
    <div className="page">
      <PageHeader
        title="Users & roles"
        lede="Peran mengikuti RBAC LiteLLM apa adanya. UI hanya menyembunyikan aksi — otorisasi tetap di gateway."
      >
        <button
          type="button"
          className="btn primary"
          disabled
          title="Belum tersambung — endpoint undangan belum dipakai UI ini"
        >
          + Undang user
        </button>
      </PageHeader>

      <Panel
        title="Anggota"
        meta={users.ok ? `${users.data.length} user` : undefined}
        flush
      >
        {users.ok ? (
          users.data.length === 0 ? (
            <EmptyState
              title="Belum ada user"
              message="Control API tidak mengembalikan user. Buat user di gateway atau lewat POST /api/users."
            />
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Daftar user dan perannya</caption>
                <thead>
                  <tr>
                    <th scope="col">Email</th>
                    <th scope="col">Nama</th>
                    <th scope="col">Peran</th>
                    <th scope="col">Team</th>
                    <th scope="col">Login terakhir</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {users.data.map((user) => (
                    <tr key={user.id}>
                      <td className="m">{user.email}</td>
                      <td>{user.name ?? "—"}</td>
                      <td>
                        <Pill tone={roleTone(user.role)}>{user.role}</Pill>
                      </td>
                      <td className="m">
                        {(user.team_id && teamName.get(user.team_id)) ?? user.team_id ?? "—"}
                      </td>
                      <td className="m">
                        {user.last_login_at
                          ? `${fmtDate(user.last_login_at)} · ${fmtRelative(user.last_login_at)}`
                          : "belum pernah"}
                      </td>
                      <td>
                        <Status
                          status={user.is_active === false ? "blocked" : "active"}
                          word={user.is_active === false ? "nonaktif" : "aktif"}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={users.error} />
        )}
      </Panel>

      <Panel title="Matriks izin" flush>
        <div className="table-wrap">
          <table className="matrix">
            <caption className="sr-only">Kemampuan per peran LiteLLM</caption>
            <thead>
              <tr>
                <th scope="col">Kemampuan</th>
                {ROLE_HEAD.map((role) => (
                  <th scope="col" key={role}>
                    {role}
                    {role === "org_admin" || role === "team_admin" ? (
                      <span style={{ marginLeft: 6 }}>
                        <Pill tone="ent">Ent</Pill>
                      </span>
                    ) : null}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {MATRIX.map((row) => (
                <tr key={row.capability}>
                  <td>{row.capability}</td>
                  {row.roles.map((allowed, index) => (
                    <td
                      key={`${row.capability}-${ROLE_HEAD[index] ?? index}`}
                      className={allowed ? "yes" : "no"}
                    >
                      {allowed ? (
                        <>
                          <span aria-hidden="true">✓</span>
                          <span className="sr-only">diizinkan</span>
                        </>
                      ) : (
                        <>
                          <span aria-hidden="true">—</span>
                          <span className="sr-only">tidak diizinkan</span>
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <div className="note warn">
        <b>Pemisahan peran.</b> Untuk sektor publik/regulated, pisahkan{" "}
        <i>operator infrastruktur</i> (boleh deploy) dari <i>pemegang budget</i> (boleh
        buat key). Satu orang memegang keduanya menghapus kontrol internal.
      </div>
    </div>
  );
}
