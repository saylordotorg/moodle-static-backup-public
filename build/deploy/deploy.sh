#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/env.sh
: "${GCP_PROJECT:?set GCP_PROJECT in deploy/env.sh}"
: "${BACKUP_CF_ACCOUNT_ID:?set BACKUP_CF_ACCOUNT_ID in deploy/env.sh}"
SA="$SA_NAME@$GCP_PROJECT.iam.gserviceaccount.com"
IMG="$REGION-docker.pkg.dev/$GCP_PROJECT/backup-site/build:$(git rev-parse --short HEAD)"
gcloud iam service-accounts describe "$SA" --project "$GCP_PROJECT" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$SA_NAME" --project "$GCP_PROJECT" --display-name "Moodle backup site builder"
echo "Share both include Sheets (Viewer) with: $SA"
echo "Reminder: $SA needs roles/secretmanager.secretAccessor on each of these secrets:"
echo "  backup-redash-key backup-r2-key-id backup-r2-secret backup-kv-namespace backup-cf-kv-token backup-n8n-webhook"
echo "  backup-roster-pepper backup-cf-analytics-token (the Learn job only; both are created in the runbook, 3.4)"
echo "  backup-sheet-learn backup-sheet-degrees vs-moodle-svc-learn vs-moodle-svc-degrees"
gcloud artifacts repositories describe backup-site --location "$REGION" --project "$GCP_PROJECT" >/dev/null 2>&1 || \
  gcloud artifacts repositories create backup-site --repository-format docker --location "$REGION" --project "$GCP_PROJECT"
gcloud builds submit --tag "$IMG" --project "$GCP_PROJECT" .
for SITE in learn degrees; do
  UP=$(echo "$SITE" | tr a-z A-Z)
  EXTRA_SECRETS=""
  if [ "$SITE" = learn ]; then   # only the Learn job checks the month's Cloudflare cost
    EXTRA_SECRETS=",CF_ANALYTICS_TOKEN=backup-cf-analytics-token:latest"
  fi
  gcloud run jobs deploy "backup-site-$SITE" --project "$GCP_PROJECT" --region "$REGION" --image "$IMG" \
    --service-account "$SA" --args "build,--site,$SITE" --task-timeout 6h --max-retries 0 --memory 2Gi --cpu 1 \
    --set-env-vars "REDASH_URL=https://redash.sylr.org,R2_BUCKET=$R2_BUCKET,R2_ENDPOINT=https://$BACKUP_CF_ACCOUNT_ID.r2.cloudflarestorage.com,BACKUP_CF_ACCOUNT_ID=$BACKUP_CF_ACCOUNT_ID" \
    --set-secrets "REDASH_ADMIN_API_KEY=backup-redash-key:latest,MOODLE_SVC_$UP=vs-moodle-svc-$SITE:latest,R2_ACCESS_KEY_ID=backup-r2-key-id:latest,R2_SECRET_ACCESS_KEY=backup-r2-secret:latest,BACKUP_CF_KV_NAMESPACE_ID=backup-kv-namespace:latest,BACKUP_CF_KV_TOKEN=backup-cf-kv-token:latest,N8N_WEBHOOK_URL=backup-n8n-webhook:latest,BACKUP_SHEET_$UP=backup-sheet-$SITE:latest,ROSTER_PEPPER=backup-roster-pepper:latest$EXTRA_SECRETS"
  gcloud run jobs add-iam-policy-binding "backup-site-$SITE" --project "$GCP_PROJECT" --region "$REGION" \
    --member "serviceAccount:$SA" --role roles/run.invoker >/dev/null
done
for SITE in learn degrees; do
  MIN=$([ "$SITE" = learn ] && echo 0 || echo 30)
  gcloud scheduler jobs describe "backup-site-$SITE" --location "$REGION" --project "$GCP_PROJECT" >/dev/null 2>&1 && ACTION=update || ACTION=create
  gcloud scheduler jobs "$ACTION" http "backup-site-$SITE" --location "$REGION" --project "$GCP_PROJECT" \
    --schedule "$MIN 2 * * *" --time-zone "America/New_York" \
    --uri "https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$GCP_PROJECT/jobs/backup-site-$SITE:run" \
    --http-method POST --oauth-service-account-email "$SA"
done
echo "Deployed. Run once now: gcloud run jobs execute backup-site-learn --region $REGION --project $GCP_PROJECT --wait"
