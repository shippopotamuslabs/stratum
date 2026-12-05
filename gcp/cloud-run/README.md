# Cloud Run Solver Service & IAM Specs (STR-342)

Declarative Cloud Run service definitions and IAM invoker policies for `stratum-solver`
and `stratum-solver-py` in project `stratum-a1a5b` (`us-central1`).

## Security Posture

- **IAM layer:** Both services enforce `--no-allow-unauthenticated` (`invoker-iam-disabled: "false"`)
  and restrict `roles/run.invoker` to project service accounts only (`*.iam.yaml`).
- **In-code OIDC layer:** Both HTTP handlers verify Google OIDC ID tokens (`Authorization: Bearer`)
  against `SOLVER_AUTH_AUDIENCE` and `SOLVER_ALLOWED_CALLER_EMAILS` before parsing request bodies.
- **Ingress:** Currently `all` because Cloud Functions Gen2 dispatches over HTTPS without Direct VPC egress.
  Once Functions dispatch is routed through VPC egress, tighten `run.googleapis.com/ingress` to `internal`.

## Apply (manual operator step)

```bash
gcloud run services replace gcp/cloud-run/stratum-solver-py.service.yaml --region=us-central1 --project=stratum-a1a5b
gcloud run services set-iam-policy stratum-solver-py gcp/cloud-run/stratum-solver-py.iam.yaml --region=us-central1 --project=stratum-a1a5b

gcloud run services replace gcp/cloud-run/stratum-solver.service.yaml --region=us-central1 --project=stratum-a1a5b
gcloud run services set-iam-policy stratum-solver gcp/cloud-run/stratum-solver.iam.yaml --region=us-central1 --project=stratum-a1a5b
```
