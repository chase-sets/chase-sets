{{- dict "apiVersion" "v1" "kind" "ConfigMap" "metadata" (dict "name" "doks-values-probe") "data" (dict "values.json" (toJson .Values)) | toJson }}
