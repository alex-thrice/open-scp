{{- define "openscp.componentName" -}}
{{- if not (regexMatch "^[a-z]([a-z0-9-]*[a-z0-9])?$" .root.Release.Name) -}}
{{- fail "the Helm release name must start with a lowercase letter and use only lowercase letters, digits and hyphens" -}}
{{- end -}}
{{- $prefixLength := int (sub 62 (len .component)) -}}
{{- printf "%s-%s" (.root.Release.Name | trunc $prefixLength | trimSuffix "-") .component -}}
{{- end -}}

{{- define "openscp.labels" -}}
app.kubernetes.io/name: openscp
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | quote }}
{{- end -}}

{{- define "openscp.selectorLabels" -}}
app.kubernetes.io/instance: {{ .root.Release.Name | quote }}
app.kubernetes.io/component: {{ .component | quote }}
{{- end -}}

{{- define "openscp.image" -}}
{{- printf "%s:%s" (required "image.repository is required" .repository) (required "image.tag is required" .tag) -}}
{{- end -}}

{{- define "openscp.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "openscp.containerSecurityContext" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: ["ALL"]
{{- end -}}

{{- define "openscp.caEnvironment" -}}
{{- if .Values.global.caBundle.configMapName -}}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/openscp/ca/ca.crt
{{- end -}}
{{- end -}}

{{- define "openscp.caMounts" -}}
{{- if .Values.global.caBundle.configMapName -}}
- name: openscp-ca
  mountPath: /etc/openscp/ca
  readOnly: true
{{- end -}}
{{- end -}}

{{- define "openscp.caVolumes" -}}
{{- if .Values.global.caBundle.configMapName -}}
- name: openscp-ca
  configMap:
    name: {{ .Values.global.caBundle.configMapName | quote }}
    items:
      - key: {{ required "global.caBundle.key is required if a CA ConfigMap is configured" .Values.global.caBundle.key | quote }}
        path: ca.crt
{{- end -}}
{{- end -}}

{{- define "openscp.secretEnv" -}}
- name: {{ .env }}
  valueFrom:
    secretKeyRef:
      name: {{ required (printf "%s requires an existing Secret name" .env) .secret | quote }}
      key: {{ required (printf "%s requires a Secret key" .env) .key | quote }}
{{- end -}}

{{- define "openscp.originAuthority" -}}
{{- if not (regexMatch "^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?/?$" .url) -}}
{{- fail (printf "%s must be an HTTPS origin without a path, query or credentials" .field) -}}
{{- end -}}
{{- $authority := .url | trimPrefix "https://" | trimSuffix "/" -}}
{{- $parts := splitList ":" $authority -}}
{{- if eq (len $parts) 2 -}}
{{- $port := atoi (last $parts) -}}
{{- if or (lt $port 1) (gt $port 65535) -}}
{{- fail (printf "%s must use a valid HTTPS port" .field) -}}
{{- end -}}
{{- if eq $port 443 -}}
{{- first $parts -}}
{{- else -}}
{{- printf "%s:%d" (first $parts) $port -}}
{{- end -}}
{{- else -}}
{{- $authority -}}
{{- end -}}
{{- end -}}
