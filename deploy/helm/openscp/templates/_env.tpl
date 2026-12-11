{{- define "openscp.env.web" -}}
{{- $web := .Values.web -}}
{{- $link := .Values.integration -}}
- name: OPENSCP_WEB_HOST
  value: "0.0.0.0"
- name: OPENSCP_WEB_PATH_BASE
  value: "/"
- name: OPENSCP_AUTH_ISSUER
  value: {{ .Values.keycloak.issuer | quote }}
- name: OPENSCP_AUTH_CLIENT_ID
  value: {{ required "web.clientId is required" $web.clientId | quote }}
- name: OPENSCP_PUBLIC_URL
  value: {{ $web.publicUrl | trimSuffix "/" | quote }}
- name: OPENSCP_ADMIN_URL
  value: {{ .Values.adminApi.publicUrl | trimSuffix "/" | quote }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_WEB_STORAGE_SECRET" "secret" $web.secrets.name "key" $web.secrets.storageKey) }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_SERVICE_TOKEN" "secret" $link.existingSecret "key" $link.serviceTokenKey) }}
{{- if $web.secrets.clientSecretKey }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_AUTH_CLIENT_SECRET" "secret" $web.secrets.name "key" $web.secrets.clientSecretKey) }}
{{- end }}
{{- if .Values.adminApi.catalogCheckUrl }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_CHECK_SERVICE_TOKEN" "secret" $link.existingSecret "key" $link.catalogCheckTokenKey) }}
{{- end }}
{{- end -}}

{{- define "openscp.env.admin-api" -}}
{{- $api := .Values.adminApi -}}
{{- $link := .Values.integration -}}
- name: OPENSCP_ADMIN_API_HOST
  value: "0.0.0.0"
- name: OPENSCP_ADMIN_API_LISTEN_PORT
  value: "8080"
- name: OPENSCP_ADMIN_PATH_BASE
  value: "/"
- name: OPENSCP_ADMIN_ISSUER
  value: {{ .Values.keycloak.issuer | quote }}
- name: OPENSCP_ADMIN_UI_CLIENT_ID
  value: {{ .Values.adminUi.clientId | quote }}
- name: OPENSCP_ADMIN_WEB_CLIENT_IDS
  value: {{ .Values.web.clientId | quote }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_DATABASE_URL" "secret" $api.secrets.name "key" $api.secrets.databaseUrlKey) }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_SERVICE_TOKEN" "secret" $link.existingSecret "key" $link.serviceTokenKey) }}
{{- if $api.authorizedClientIds }}
- name: OPENSCP_ADMIN_AUTHORIZED_CLIENT_IDS
  value: {{ $api.authorizedClientIds | join "," | quote }}
{{- end }}
{{- if $api.secretKeyId }}
- name: OPENSCP_ADMIN_SECRET_KEY_ID
  value: {{ $api.secretKeyId | quote }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_SECRET_KEYS" "secret" $api.secrets.name "key" $api.secrets.catalogKeysKey) }}
{{- end }}
{{- if $api.directory.clientId }}
- name: OPENSCP_ADMIN_DIRECTORY_CLIENT_ID
  value: {{ $api.directory.clientId | quote }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_DIRECTORY_CLIENT_SECRET" "secret" $api.secrets.name "key" $api.directory.secretKey) }}
{{- end }}
{{- if $api.catalogCheckUrl }}
- name: OPENSCP_ADMIN_CHECK_URL
  value: {{ $api.catalogCheckUrl | quote }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_CHECK_SERVICE_TOKEN" "secret" $link.existingSecret "key" $link.catalogCheckTokenKey) }}
{{- end }}
{{- end -}}

{{- define "openscp.env.admin-ui" -}}
{{- $ui := .Values.adminUi -}}
- name: OPENSCP_ADMIN_UI_HOST
  value: "0.0.0.0"
- name: OPENSCP_ADMIN_UI_LISTEN_PORT
  value: "8080"
- name: OPENSCP_ADMIN_UI_PATH_BASE
  value: "/"
- name: OPENSCP_ADMIN_ISSUER
  value: {{ .Values.keycloak.issuer | quote }}
- name: OPENSCP_ADMIN_UI_PUBLIC_URL
  value: {{ $ui.publicUrl | trimSuffix "/" | quote }}
- name: OPENSCP_ADMIN_UI_CLIENT_ID
  value: {{ required "adminUi.clientId is required" $ui.clientId | quote }}
- name: OPENSCP_ADMIN_API_URL
  value: {{ .Values.adminApi.publicUrl | trimSuffix "/" | quote }}
{{- if $ui.secrets.clientSecretKey }}
{{ include "openscp.secretEnv" (dict "env" "OPENSCP_ADMIN_UI_CLIENT_SECRET" "secret" $ui.secrets.name "key" $ui.secrets.clientSecretKey) }}
{{- end }}
{{- end -}}
