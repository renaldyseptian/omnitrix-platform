import type { Metadata } from "next";
import { apiGet, type Model, type Node } from "@/lib/api";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { ApiError } from "@/components/empty-state";
import { DeployWizard } from "@/components/deploy-wizard";

export const metadata: Metadata = { title: "Deploy model" };

export default async function DeployPage() {
  const [fleet, models] = await Promise.all([
    apiGet<Node[]>("/api/fleet"),
    apiGet<Model[]>("/api/models"),
  ]);

  const errors = [fleet, models]
    .filter((result): result is { ok: false; error: string; status: number } => !result.ok)
    .map((result) => result.error);

  return (
    <div className="page">
      <PageHeader
        title="Deploy model"
        lede="Pilih node, pilih model, lalu deploy. Bobot dari repo NFS lokal, runtime Vulkan."
      />

      {fleet.ok && models.ok ? (
        <DeployWizard nodes={fleet.data} models={models.data} />
      ) : (
        <Panel>
          <ApiError
            message={errors.join(" ")}
            hint="Deploy butuh daftar node dan model. Periksa control API lalu muat ulang."
          />
        </Panel>
      )}

      <div className="note">
        <b>Residency adalah keputusan, bukan detail.</b> Model eksternal ditandai sebelum
        deploy dan diperingatkan lagi di ringkasan. Deploy lokal tidak mengirim data ke
        luar premises.
      </div>
    </div>
  );
}
