{{- define "chase-sets-platform.name" -}}
{{- default .Chart.Name .Values.global.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.fullname" -}}
{{- if .Values.global.fullnameOverride -}}
{{- .Values.global.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "chase-sets-platform.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "chase-sets-platform.serviceAccountName" -}}
{{- if .Values.global.serviceAccount.create -}}
{{- default (include "chase-sets-platform.fullname" .) .Values.global.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.global.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "chase-sets-platform.bootstrapQuiesceServiceAccountName" -}}
{{- printf "%s-bootstrap-quiesce" (include "chase-sets-platform.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.image" -}}
{{- $image := .Values.global.image -}}
{{- $repository := printf "%s/%s/%s" $image.registry $image.registryName $image.repository -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $repository $image.digest -}}
{{- else -}}
{{- printf "%s:%s" $repository $image.tag -}}
{{- end -}}
{{- end -}}

{{- define "chase-sets-platform.imagePullSecrets" -}}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "chase-sets-platform.componentName" -}}
{{- printf "%s-%s" (include "chase-sets-platform.fullname" .root) .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.previewPostgresName" -}}
{{- printf "%s-preview-postgres" (include "chase-sets-platform.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.previewPostgresTlsName" -}}
{{- printf "%s-preview-postgres-tls" (include "chase-sets-platform.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.observabilityName" -}}
{{- printf "%s-observability" (include "chase-sets-platform.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.observabilityServiceName" -}}
{{- printf "%s-collector" (include "chase-sets-platform.observabilityName" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.canaryServiceName" -}}
{{- $component := index .root.Values.components .name -}}
{{- $suffix := default "canary" $component.rollout.canary.canaryServiceSuffix -}}
{{- printf "%s-%s" (include "chase-sets-platform.componentName" .) $suffix | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.rolloutIngressName" -}}
{{- printf "%s-%s-stable" (include "chase-sets-platform.fullname" .root) .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.uploadsIngressName" -}}
{{- /* Shorten the release's part, never the suffix: these names must differ from each other and from the base Ingress. */ -}}
{{- $suffix := printf "-uploads-%s" .name -}}
{{- printf "%s%s" (include "chase-sets-platform.fullname" .root | trunc (int (sub 63 (len $suffix))) | trimSuffix "-") $suffix -}}
{{- end -}}

{{- define "chase-sets-platform.analysisTemplateName" -}}
{{- printf "%s-%s-readiness" (include "chase-sets-platform.fullname" .root) .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "chase-sets-platform.selectorLabels" -}}
app.kubernetes.io/name: {{ include "chase-sets-platform.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{- define "chase-sets-platform.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{ include "chase-sets-platform.selectorLabels" . }}
{{- end -}}

{{- /*
  Env precedence: secret > component envOverrides > global envOverrides >
  CHASE_SETS_INTERNAL_API_ORIGIN (derived from the release fullname) > base value.

  The in-cluster platform-api Service name is derived from the release fullname
  (`<release>-<chart>-platform-api`), so an origin baked into values.yaml only
  resolves for the release it was rendered against (`chase-sets-platform`, i.e.
  staging/production). Previews deploy under release `chase-sets-pr-<n>`, whose
  API Service is `chase-sets-pr-<n>-chase-sets-platform-platform-api`; the baked
  origin then points at a non-existent host and the webs get ENOTFOUND / 503 on
  actor resolution. Compute CHASE_SETS_INTERNAL_API_ORIGIN from the chart
  fullname so it always matches the actual Service for the current release, in
  every environment. An explicit envOverride still wins.
*/ -}}
{{- define "chase-sets-platform.env" -}}
{{- $root := .root -}}
{{- $envOverrides := default dict $root.Values.global.envOverrides -}}
{{- $componentEnvOverrides := default dict .component.envOverrides -}}
{{- $nativeHost := default dict .component.nativeHost -}}
{{- range .component.env }}
- name: {{ default .name .as | quote }}
  {{- if eq .name "CHASE_SETS_DEPLOYMENT_INSTANCE" }}
  value: {{ list "support-deployment-instance/v1" $root.Release.Namespace $root.Release.Name | toJson | quote }}
  {{- else if eq .name "CHASE_SETS_IMPLEMENTATION_SHA" }}
  value: {{ $root.Values.global.image.tag | quote }}
  {{- else if and (eq .name "PORT") $nativeHost.enabled }}
  value: {{ int $nativeHost.upstreamPort | quote }}
  {{- else if .secret }}
  valueFrom:
    secretKeyRef:
      name: {{ default $root.Values.global.existingSecretName .secretName | quote }}
      key: {{ default .name .secretKey | quote }}
      {{- if .optional }}
      optional: true
      {{- end }}
  {{- else if hasKey $componentEnvOverrides .name }}
  value: {{ index $componentEnvOverrides .name | quote }}
  {{- else if hasKey $envOverrides .name }}
  value: {{ index $envOverrides .name | quote }}
  {{- else if or (eq .name "CHASE_SETS_INTERNAL_API_ORIGIN") (eq .name "PLATFORM_API_ORIGIN") }}
  value: {{ printf "http://%s:8080" (include "chase-sets-platform.componentName" (dict "root" $root "name" "platform-api")) | quote }}
  {{- else }}
  value: {{ default "" .value | quote }}
  {{- end }}
{{- end }}
{{- /*
  The runtime pool admits plaintext preview Postgres only for this exact host,
  the Service preview-postgres.yaml names for this release. It is chart-derived
  so no values or envOverride can widen it.
*/ -}}
{{- if $root.Values.previewPostgres.enabled }}
- name: "CHASE_SETS_PREVIEW_POSTGRES_HOST"
  value: {{ include "chase-sets-platform.previewPostgresName" $root | quote }}
{{- end }}
{{- if and (eq .component.kind "job") .component.job.quiesce.enabled }}
- name: "CHASE_SETS_QUIESCE_MODE"
  value: "helm-hook"
- name: "CHASE_SETS_QUIESCE_POD_NAME"
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: "CHASE_SETS_QUIESCE_OWNER"
  value: "helm-hook:$(CHASE_SETS_QUIESCE_POD_NAME)"
- name: "CHASE_SETS_QUIESCE_DEPLOYMENTS"
  value: {{ include "chase-sets-platform.quiesceDeployments" . | quote }}
- name: "CHASE_SETS_QUIESCE_TIMEOUT_SECONDS"
  value: {{ .component.job.quiesce.timeoutSeconds | quote }}
- name: "CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS"
  value: {{ .component.job.quiesce.commandTimeoutSeconds | quote }}
- name: "CHASE_SETS_QUIESCE_POLL_INTERVAL_MS"
  value: {{ .component.job.quiesce.pollIntervalMs | quote }}
- name: "CHASE_SETS_QUIESCE_RESTORE_ON_FAILURE"
  value: {{ .component.job.quiesce.restoreOnFailure | quote }}
- name: "CHASE_SETS_QUIESCE_IGNORE_MISSING_DEPLOYMENTS"
  value: {{ .component.job.quiesce.ignoreMissingDeployments | quote }}
{{- end }}
{{- end -}}

{{- /*
  What a native host gets besides its port and its upstream. nativeHost.componentEnv names settings
  of its component, so a value or a secret has one source. nativeHost.componentEnvAs does the same for
  those the host knows by another name: the host's name, then the component's. nativeHost.env holds the
  host's own. HOSTS is every name the component is called by: its Service, and each ingress host with a path to it.
*/ -}}
{{- define "chase-sets-platform.nativeHostEnv" -}}
{{- $root := .root -}}
{{- $name := .name -}}
{{- $component := .component -}}
{{- $hosts := list (include "chase-sets-platform.componentName" .) -}}
{{- range $root.Values.doksIngress.hosts -}}
{{- $host := .host -}}
{{- range .paths -}}
{{- if eq .service $name -}}
{{- $hosts = append $hosts $host -}}
{{- end -}}
{{- end -}}
{{- end }}
- name: "HOSTS"
  value: {{ $hosts | uniq | join "," | quote }}
{{- range $setting, $value := $component.nativeHost.env }}
- name: {{ $setting | quote }}
  value: {{ $value | quote }}
{{- end }}
{{- $env := list -}}
{{- $wanted := list -}}
{{- range $setting := $component.nativeHost.componentEnv -}}
{{- $wanted = append $wanted (dict "as" $setting "setting" $setting "by" "componentEnv") -}}
{{- end -}}
{{- range $as, $setting := $component.nativeHost.componentEnvAs -}}
{{- if has $as (default list $component.nativeHost.componentEnv) -}}
{{- fail (printf "nativeHost.componentEnv and nativeHost.componentEnvAs both name %s" $as) -}}
{{- end -}}
{{- if or (hasKey (default dict $component.nativeHost.env) $as) (has $as (list "HOST" "HOSTS" "PORT" "PLATFORM_API_RELAYS" "PLATFORM_API_UPSTREAM")) -}}
{{- fail (printf "nativeHost.componentEnvAs names %s, which the host is given already" $as) -}}
{{- end -}}
{{- $wanted = append $wanted (dict "as" $as "setting" $setting "by" "componentEnvAs") -}}
{{- end -}}
{{- range $one := $wanted -}}
{{- $found := false -}}
{{- range $component.env -}}
{{- if eq .name $one.setting -}}
{{- $env = append $env (merge (dict "as" $one.as) .) -}}
{{- $found = true -}}
{{- end -}}
{{- end -}}
{{- if not $found -}}
{{- fail (printf "nativeHost.%s names %s, which %s does not set" $one.by $one.setting $name) -}}
{{- end -}}
{{- end -}}
{{- $shared := dict "kind" $component.kind "env" $env "envOverrides" $component.envOverrides -}}
{{- include "chase-sets-platform.env" (dict "root" $root "name" $name "component" $shared) -}}
{{- end -}}

{{- define "chase-sets-platform.quiesceDeployments" -}}
{{- $root := .root -}}
{{- $names := list -}}
{{- range .component.job.quiesce.targetComponents -}}
{{- $names = append $names (include "chase-sets-platform.componentName" (dict "root" $root "name" .)) -}}
{{- end -}}
{{- join "," $names -}}
{{- end -}}

{{- /*
  Optional per-component pod spread. The chart, not the values file, owns
  labelSelector: every constraint matches this component's own selectorLabels,
  so a spread can never count a sibling component's pods toward its skew (an
  `omit` drops any labelSelector supplied in values). A component that sets no
  constraints renders nothing, so this seam is additive for every environment
  that does not use it.
*/ -}}
{{- define "chase-sets-platform.topologySpreadConstraints" -}}
{{- $selectorLabels := include "chase-sets-platform.selectorLabels" (dict "root" .root "name" .name) -}}
{{- if .component.topologySpreadConstraints }}
topologySpreadConstraints:
{{- range .component.topologySpreadConstraints }}
  - {{ toYaml (omit . "labelSelector") | nindent 4 | trim }}
    labelSelector:
      matchLabels:
{{- $selectorLabels | nindent 8 }}
{{- end }}
{{- end }}
{{- end -}}

{{- /*
  Where a component runs beside others: it prefers the nodes of the components in `near`, and never runs on a node of
  the ones in `neverBeside`. Kubernetes holds the second rule in both directions, so a component that has it needs a
  lower priority than the ones it names, or it could keep them from starting.
*/ -}}
{{- define "chase-sets-platform.nodePlacement" -}}
{{- $root := .root -}}
{{- with .component.nodePlacement }}
{{- if or $root.Values.global.previewStackColocation (not (empty $root.Values.global.affinity)) }}
{{- fail "nodePlacement cannot be combined with global.affinity or global.previewStackColocation" }}
{{- end }}
affinity:
{{- with .near }}
  podAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
{{- range . }}
      - weight: 100
        podAffinityTerm:
          topologyKey: kubernetes.io/hostname
          labelSelector:
            matchLabels:
{{ include "chase-sets-platform.selectorLabels" (dict "root" $root "name" .) | nindent 14 }}
{{- end }}
{{- end }}
{{- with .neverBeside }}
{{- if ge (int (dig "value" 0 ($.component.priorityClass | default dict))) 0 }}
{{- fail "nodePlacement.neverBeside needs a priorityClass with a value below 0" }}
{{- end }}
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
{{- range . }}
      - topologyKey: kubernetes.io/hostname
        labelSelector:
          matchLabels:
{{ include "chase-sets-platform.selectorLabels" (dict "root" $root "name" .) | nindent 12 }}
{{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "chase-sets-platform.previewStackAffinity" -}}
{{- if .Values.global.previewStackColocation }}
{{- if not (empty .Values.global.affinity) }}
{{- fail "global.affinity cannot be set when global.previewStackColocation is enabled" }}
{{- end }}
{{- /* Preferred, so that a stack whose node has filled up continues on another node instead of staying Pending. */}}
affinity:
  podAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        podAffinityTerm:
          topologyKey: kubernetes.io/hostname
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: {{ include "chase-sets-platform.name" . | quote }}
              app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end }}
{{- end -}}

{{- define "chase-sets-platform.podSpec" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- $managedPostgresCa := and $component.managedPostgresCa $root.Values.global.managedPostgresCaSha256 -}}
{{- /*
  A preview release's worker runs the native Discovery host, which connects only
  verified: it trusts the CA preview-postgres.yaml issues for this release, for
  this release's preview Postgres host only. So does a service's native host that opens databases, and a
  Job's native command.
*/ -}}
{{- $isQuiesceJob := and (eq $component.kind "job") $component.job.quiesce.enabled -}}
{{- /*
  job.nativeCommand runs in place of the component's command, without Node. It gets the signal of a pod that has
  to end, and needs the time to let the worker come back.
*/ -}}
{{- $nativeCommand := "" -}}
{{- if eq $component.kind "job" -}}
{{- $nativeCommand = default "" $component.job.nativeCommand -}}
{{- end -}}
{{- if and $nativeCommand (not (hasKey $component "terminationGracePeriodSeconds")) -}}
{{- fail "job.nativeCommand requires terminationGracePeriodSeconds, which must cover letting the worker come back" -}}
{{- end -}}
{{- $previewPostgresCa := and $root.Values.previewPostgres.enabled (or (eq .name "platform-worker") (ne $nativeCommand "")) -}}
{{- /*
  With nativeHost.enabled, a service's pod also runs that service's Rust host. It takes the
  component's port, answers what it owns and relays the rest over loopback to the component's
  own container, which moves to nativeHost.upstreamPort and keeps its name and its probes. The
  pod is ready only when both are.
*/ -}}
{{- $nativeHost := default dict $component.nativeHost -}}
{{- if $nativeHost.enabled -}}
{{- if or (ne $component.kind "service") (hasKey $component "image") (not $component.port) (not $nativeHost.upstreamPort) (eq (int $component.port) (int $nativeHost.upstreamPort)) -}}
{{- fail "nativeHost requires a service on the platform image and an upstreamPort other than its port" -}}
{{- end -}}
{{- if not (hasKey $component "terminationGracePeriodSeconds") -}}
{{- fail "nativeHost requires terminationGracePeriodSeconds, which must cover its drain delays" -}}
{{- end -}}
{{- if le (int $nativeHost.upstreamDrainDelaySeconds) (int $nativeHost.drainDelaySeconds) -}}
{{- fail "nativeHost.upstreamDrainDelaySeconds must be longer than nativeHost.drainDelaySeconds" -}}
{{- end -}}
{{- end -}}
{{- /*
  With nativeHost.alone the component's own container is left out, so the host has nobody to relay to. That shows
  in a preview what the component still does. No other environment may have it.
*/ -}}
{{- $isAlone := default false $nativeHost.alone -}}
{{- if and $isAlone (not $nativeHost.enabled) -}}
{{- fail "nativeHost.alone requires nativeHost.enabled" -}}
{{- end -}}
{{- if and $isAlone (ne (toString (get (default dict $root.Values.global.envOverrides) "DEPLOYMENT_ENVIRONMENT")) "preview") -}}
{{- fail "nativeHost.alone is for previews only" -}}
{{- end -}}
{{- if hasKey $component "preStopSleepSeconds" -}}
{{- if or $nativeHost.enabled (lt (int $component.preStopSleepSeconds) 1) (not (hasKey $component "terminationGracePeriodSeconds")) -}}
{{- fail "preStopSleepSeconds needs at least a second and a terminationGracePeriodSeconds, and no nativeHost" -}}
{{- end -}}
{{- if le (int $component.terminationGracePeriodSeconds) (int $component.preStopSleepSeconds) -}}
{{- fail "terminationGracePeriodSeconds must be longer than preStopSleepSeconds" -}}
{{- end -}}
{{- end -}}
{{- $nativeHostPreviewCa := and $nativeHost.enabled $nativeHost.componentEnv $root.Values.previewPostgres.enabled -}}
{{- $portName := ternary "upstream" "http" (default false $nativeHost.enabled) -}}
{{- if $isQuiesceJob }}
serviceAccountName: {{ include "chase-sets-platform.bootstrapQuiesceServiceAccountName" $root }}
{{- else }}
serviceAccountName: {{ include "chase-sets-platform.serviceAccountName" $root }}
{{- end }}
{{- if hasKey $component "terminationGracePeriodSeconds" }}
{{- $grace := $component.terminationGracePeriodSeconds }}
{{- if or (not (or (kindIs "float64" $grace) (kindIs "int64" $grace) (kindIs "int" $grace))) (lt (int $grace) 1) }}
{{- fail "terminationGracePeriodSeconds must be a positive number of seconds" }}
{{- end }}
terminationGracePeriodSeconds: {{ int $grace }}
{{- end }}
{{ include "chase-sets-platform.imagePullSecrets" $root }}
{{- with merge (dict) (default dict $component.nodeSelector) (default dict $root.Values.global.nodeSelector) }}
nodeSelector:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- if $root.Values.global.previewStackColocation }}
{{ include "chase-sets-platform.previewStackAffinity" $root }}
{{- else }}
{{- with $root.Values.global.affinity }}
affinity:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- end }}
{{- include "chase-sets-platform.nodePlacement" . }}
{{- if $component.priorityClass }}
priorityClassName: {{ include "chase-sets-platform.componentName" (dict "root" $root "name" .name) | quote }}
{{- end }}
{{- with $root.Values.global.tolerations }}
tolerations:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- include "chase-sets-platform.topologySpreadConstraints" . }}
containers:
{{- if not $isAlone }}
  - name: {{ .name | quote }}
    {{- if hasKey $component "image" }}
    image: {{ required "component.image is required for separately built components" $component.image | quote }}
    {{- else }}
    image: {{ include "chase-sets-platform.image" $root | quote }}
    {{- end }}
    imagePullPolicy: {{ $root.Values.global.image.pullPolicy | quote }}
    command:
      - "sh"
      - "-lc"
    args:
      {{- if and $isQuiesceJob $nativeCommand }}
      - {{ printf "exec /usr/local/bin/chase-sets-platform-api workers-stopped -- %s" $nativeCommand | quote }}
      {{- else if $nativeCommand }}
      - {{ printf "exec %s" $nativeCommand | quote }}
      {{- else if $isQuiesceJob }}
      - {{ printf "node ./infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs -- %s" $component.command | quote }}
      {{- else }}
      - {{ $component.command | quote }}
      {{- end }}
    {{- if $component.port }}
    ports:
      - name: {{ $portName }}
        containerPort: {{ ternary $nativeHost.upstreamPort $component.port (default false $nativeHost.enabled) }}
        protocol: TCP
    {{- end }}
    env:
{{ include "chase-sets-platform.env" . | nindent 6 }}
    {{- if or $managedPostgresCa $previewPostgresCa }}
    volumeMounts:
      {{- if $managedPostgresCa }}
      - name: "managed-postgres-ca"
        mountPath: "/var/run/secrets/chase-sets/managed-postgres"
        readOnly: true
      {{- end }}
      {{- if $previewPostgresCa }}
      - name: "preview-postgres-ca"
        mountPath: "/var/run/secrets/chase-sets/preview-postgres"
        readOnly: true
      {{- end }}
    {{- end }}
    {{- /*
      Probe wiring is intentionally decoupled and each path has exactly one
      source of truth:
        - readinessProbe always uses healthPath (DB-aware; gates traffic/rollout).
        - startupProbe exists only if startupPath is set (boot-grace window;
          purely about *whether* a startup probe exists, not which path
          liveness uses).
        - livenessProbe uses livenessPath if the component sets one
          (process-life check, e.g. /health/live), else falls back to
          healthPath unchanged for every component that has not opted in.
      Before #4765 startupPath doubled as "the liveness path", which coupled
      an unrelated boot-grace concern to liveness and left platform-api's
      liveness on the DB-aware healthPath by default with tight Kubernetes
      defaults (timeout=1s period=10s failureThreshold=3) -- proven in a live
      preview namespace to kill healthy pods (Exit Code 137) under nothing
      worse than brief DB or event-loop pressure.
    */ -}}
    {{- if and $component.port $component.healthPath }}
    readinessProbe:
      httpGet:
        path: {{ $component.healthPath | quote }}
        port: {{ $portName }}
      {{- with $component.readinessProbe }}
{{ toYaml . | nindent 6 }}
      {{- end }}
    {{- if $component.startupPath }}
    startupProbe:
      httpGet:
        path: {{ $component.startupPath | quote }}
        port: {{ $portName }}
      periodSeconds: 10
      failureThreshold: 30
    {{- end }}
    livenessProbe:
      httpGet:
        path: {{ default $component.healthPath $component.livenessPath | quote }}
        port: {{ $portName }}
      {{- with $component.livenessProbe }}
{{ toYaml . | nindent 6 }}
      {{- end }}
    {{- end }}
    {{- if $nativeHost.enabled }}
    {{- /*
      Both containers are told to stop at once. This one waits until the native host has stopped
      taking requests, so nothing it accepted is relayed to a closed port.
    */}}
    lifecycle:
      preStop:
        exec:
          command: ["sleep", {{ int $nativeHost.upstreamDrainDelaySeconds | quote }}]
    {{- else if hasKey $component "preStopSleepSeconds" }}
    {{- /*
      The ingress still sends requests here until it has heard that the pod is going. The kubelet
      does the waiting, so the image needs no sleep program.
    */}}
    lifecycle:
      preStop:
        sleep:
          seconds: {{ int $component.preStopSleepSeconds }}
    {{- end }}
    {{- with $component.resources }}
    resources:
{{ toYaml . | nindent 6 }}
    {{- end }}
{{- end }}
{{- if $nativeHost.enabled }}
  - name: {{ printf "%s-native" .name | quote }}
    image: {{ include "chase-sets-platform.image" $root | quote }}
    imagePullPolicy: {{ $root.Values.global.image.pullPolicy | quote }}
    command: [{{ required "nativeHost.command is required" $nativeHost.command | quote }}]
    ports:
      - name: http
        containerPort: {{ $component.port }}
        protocol: TCP
    env:
      {{- /* Without it Corten listens on loopback only. */}}
      - name: "HOST"
        value: "0.0.0.0"
      - name: "PORT"
        value: {{ int $component.port | quote }}
      - name: "PLATFORM_API_UPSTREAM"
        value: {{ printf "http://127.0.0.1:%d" (int $nativeHost.upstreamPort) | quote }}
      {{- if $isAlone }}
      - name: "PLATFORM_API_RELAYS"
        value: "refused"
      {{- end }}
{{- if or $nativeHost.componentEnv $nativeHost.componentEnvAs }}
{{ include "chase-sets-platform.nativeHostEnv" . | trim | indent 6 }}
    {{- if or $managedPostgresCa $nativeHostPreviewCa }}
    volumeMounts:
      {{- if $managedPostgresCa }}
      - name: "managed-postgres-ca"
        mountPath: "/var/run/secrets/chase-sets/managed-postgres"
        readOnly: true
      {{- end }}
      {{- if $nativeHostPreviewCa }}
      - name: "preview-postgres-ca"
        mountPath: "/var/run/secrets/chase-sets/preview-postgres"
        readOnly: true
      {{- end }}
    {{- end }}
{{- end }}
    readinessProbe:
      httpGet:
        path: "/native-host/ready"
        port: http
    livenessProbe:
      httpGet:
        path: "/native-host/live"
        port: http
      {{- with $component.livenessProbe }}
{{ toYaml . | nindent 6 }}
      {{- end }}
    {{- /* Requests still arrive while the Service forgets this pod. */}}
    lifecycle:
      preStop:
        exec:
          command: ["sleep", {{ int $nativeHost.drainDelaySeconds | quote }}]
    resources:
{{ toYaml (required "nativeHost.resources is required" $nativeHost.resources) | nindent 6 }}
{{- end }}
{{- if or $managedPostgresCa $previewPostgresCa $nativeHostPreviewCa }}
volumes:
  {{- if $managedPostgresCa }}
  - name: "managed-postgres-ca"
    secret:
      secretName: {{ $root.Values.global.existingSecretName | quote }}
      items:
        - key: "managed-postgres-ca.crt"
          path: "ca.crt"
  {{- end }}
  {{- if or $previewPostgresCa $nativeHostPreviewCa }}
  - name: "preview-postgres-ca"
    secret:
      secretName: {{ include "chase-sets-platform.previewPostgresTlsName" $root | quote }}
      items:
        - key: "ca.crt"
          path: "ca.crt"
  {{- end }}
{{- end }}
{{- end -}}
