<template>
  <div>
    <div class="page-header">
      <h2 class="page-title">{{ t("accounts.title") }}</h2>
      <div class="page-header-actions">
        <input
          v-model="searchText"
          class="form-input"
          style="width: 200px"
          :placeholder="t('common.search')"
        />
        <button
          v-if="accounts.length"
          class="btn btn-secondary"
          @click="toggleSelectAll"
        >
          {{ allSelected ? t("common.deselectAll") : t("common.selectAll") }}
        </button>
        <!-- Bulk actions on the current selection, consolidated into one menu -->
        <div v-if="selectedIds.size > 0" class="bulk-menu">
          <button class="btn btn-secondary" @click="bulkMenuOpen = !bulkMenuOpen">
            <i class="fa-solid fa-list-check"></i>
            {{ t("accounts.bulkActions.btn") }} ({{ selectedIds.size }})
            <i class="fa-solid fa-caret-down" style="margin-left: 4px"></i>
          </button>
          <div
            v-if="bulkMenuOpen"
            class="bulk-menu-backdrop"
            @click="bulkMenuOpen = false"
          ></div>
          <div v-if="bulkMenuOpen" class="bulk-menu-list">
            <button
              class="bulk-menu-item"
              :disabled="spamBulkRunning"
              @click="runBulk(openBulkSpam)"
            >
              <i class="fa-solid fa-user-shield"></i>
              {{ t("accounts.checkSpamSelected") }}
            </button>
            <button
              class="bulk-menu-item"
              :disabled="bulkFetchRunning"
              @click="runBulk(openBulkFetch)"
            >
              <i class="fa-solid fa-arrows-rotate"></i>
              {{ t("accounts.bulkFetch.btn") }}
            </button>
            <button class="bulk-menu-item" @click="runBulk(openBulkRename)">
              <i class="fa-solid fa-i-cursor"></i>
              {{ t("accounts.bulkRename.btn") }}
            </button>
            <button class="bulk-menu-item" @click="runBulk(openBulkNotes)">
              <i class="fa-solid fa-note-sticky"></i>
              {{ t("accounts.setNotesSelected") }}
            </button>
            <button class="bulk-menu-item" @click="runBulk(openExportWarn)">
              <i class="fa-solid fa-file-export"></i>
              {{ t("accounts.exportSelectedBtn") }}
            </button>
            <template v-if="bulkMgmtEnabled">
              <div class="bulk-menu-divider"></div>
              <button class="bulk-menu-item" @click="runBulk(openBulkTgRename)">
                <i class="fa-solid fa-address-card"></i>
                {{ t("accounts.bulkTgRename.btn") }}
              </button>
              <button class="bulk-menu-item" @click="runBulk(openBulkCred)">
                <i class="fa-solid fa-user-lock"></i>
                {{ t("accounts.bulkCred.btn") }}
              </button>
              <button class="bulk-menu-item" @click="runBulk(openBulkEmail)">
                <i class="fa-solid fa-envelope"></i>
                {{ t("accounts.bulkEmail.btn") }}
              </button>
              <button class="bulk-menu-item" @click="runBulk(openBulkPasskey)">
                <i class="fa-solid fa-key"></i>
                {{ t("accounts.bulkPasskey.btn") }}
              </button>
            </template>
          </div>
        </div>
        <button v-else class="btn btn-secondary" @click="openExportWarn">
          <i class="fa-solid fa-file-export"></i> {{ t("accounts.exportBtn") }}
        </button>
        <button class="btn btn-secondary" @click="showExtra = !showExtra">
          <i
            class="fa-solid"
            :class="showExtra ? 'fa-eye-slash' : 'fa-eye'"
          ></i>
          {{
            showExtra
              ? t("accounts.hideExtraInfoToggle")
              : t("accounts.showExtraInfoToggle")
          }}
        </button>
        <button class="btn btn-secondary" @click="openImport">
          <i class="fa-solid fa-file-import"></i> {{ t("accounts.importBtn") }}
        </button>
        <button
          v-if="bulkMgmtEnabled"
          class="btn btn-secondary"
          @click="openBulkAdd"
        >
          <i class="fa-solid fa-layer-group"></i>
          {{ t("accounts.bulkAdd.btn") }}
        </button>
        <button class="btn btn-primary" @click="openAdd">
          <i class="fa-solid fa-plus"></i> {{ t("accounts.addBtn") }}
        </button>
      </div>
    </div>

    <div class="card">
      <PaginationBar
        v-model:page="page"
        v-model:page-size="pageSize"
        :total="total"
      />
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th style="width: 20px"></th>
              <th class="sortable" @click="sortBy('name')">
                {{ t("common.name") }}<i :class="sortIcon('name')"></i>
              </th>
              <th class="sortable" @click="sortBy('phone')">
                {{ t("accounts.colPhone") }}<i :class="sortIcon('phone')"></i>
              </th>
              <th class="col-hide-mobile">{{ t("accounts.colTgName") }}</th>
              <th class="sortable" @click="sortBy('status')">
                {{ t("accounts.colStatus") }}<i :class="sortIcon('status')"></i>
              </th>
              <th :class="extraColClass">{{ t("accounts.colExtraInfo") }}</th>
              <th class="col-hide-mobile sortable" @click="sortBy('created')">
                {{ t("accounts.colAdded") }}<i :class="sortIcon('created')"></i>
              </th>
              <th>{{ t("common.actions") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!accounts.length">
              <td :colspan="showExtra ? 8 : 7" class="empty">{{ t("accounts.noAccounts") }}</td>
            </tr>
            <tr
              v-for="(a, idx) in accounts"
              :key="a.id"
              :class="[
                a.disabled ? 'row-disabled' : '',
                dragOverIdx === idx ? 'drag-over' : '',
                selectedIds.has(a.id) ? 'row-selected' : '',
              ]"
              style="cursor: pointer"
              :draggable="!searchText.trim() && !sortKey"
              @click="toggleSelect(a.id, idx, $event)"
              @dragstart="onDragStart(idx, $event)"
              @dragover.prevent="dragOverIdx = idx"
              @dragleave="dragOverIdx = null"
              @drop.prevent="onDrop(idx)"
              @dragend="dragOverIdx = null"
            >
              <td class="drag-handle" title="Drag to reorder">
                <i class="fa-solid fa-grip-vertical"></i>
              </td>
              <td>
                {{ a.name }}
                <span
                  v-if="a.disabled"
                  class="badge badge-grey"
                  style="margin-left: 6px; font-size: 10px"
                  >{{ t("accounts.disabled") }}</span
                >
                <span
                  v-if="a.appClientId"
                  class="badge badge-blue"
                  style="margin-left: 4px; font-size: 10px"
                  >{{
                    appClientsList.find((c) => c.id === a.appClientId)?.name ??
                    a.appClientId
                  }}</span
                >
                <span
                  v-if="a.proxyId"
                  class="badge badge-purple"
                  style="margin-left: 4px; font-size: 10px"
                  ><i
                    class="fa-solid fa-shield-halved"
                    style="margin-right: 3px"
                  ></i
                  >{{
                    proxiesList.find((p) => p.id === a.proxyId)?.name ?? "Proxy"
                  }}</span
                >
                <div
                  v-if="a.resolvedDeviceModel"
                  class="device-model-preview"
                  :title="t('accounts.deviceModelPreview')"
                >
                  <i class="fa-solid fa-mobile-screen"></i>
                  {{ a.resolvedDeviceModel }}
                </div>
              </td>
              <td>
                <div class="phone-mask-row">
                  <span>{{
                    revealedPhoneIds.has(a.id)
                      ? a.phoneNumber
                      : maskPhone(a.phoneNumber)
                  }}</span>
                  <button
                    type="button"
                    class="phone-eye-btn"
                    :title="
                      revealedPhoneIds.has(a.id)
                        ? (locale === 'zh' ? '隐藏手机号' : 'Hide phone')
                        : (locale === 'zh' ? '显示手机号' : 'Show phone')
                    "
                    @click.stop="toggleRevealPhone(a.id)"
                  >
                    <i
                      :class="
                        revealedPhoneIds.has(a.id)
                          ? 'fa-regular fa-eye-slash'
                          : 'fa-regular fa-eye'
                      "
                    ></i>
                  </button>
                </div>
                <div
                  v-if="phoneCountry(a.phoneNumber)"
                  class="phone-country"
                  :title="phoneCountry(a.phoneNumber)!.name"
                >
                  <span class="phone-country-flag">{{
                    phoneCountry(a.phoneNumber)!.flag
                  }}</span>
                  {{ phoneCountry(a.phoneNumber)!.name }}
                </div>
              </td>
              <td class="col-hide-mobile">
                <div class="tg-name-cell">
                  <span v-if="metaLoading.has(a.id)" class="tg-name-loading">
                    <span class="spinner-xs"></span>
                  </span>
                  <template v-else-if="a.tgDisplayName">
                    <span class="tg-name-text">{{ a.tgDisplayName }}</span>
                    <span v-if="a.tgUsername" class="tg-name-username"
                      >@{{ a.tgUsername }}</span
                    >
                  </template>
                  <button
                    v-if="a.authStatus === 'authenticated'"
                    class="btn btn-xs btn-ghost btn-icon tg-name-refresh"
                    :disabled="metaLoading.has(a.id)"
                    title="Refresh TG name"
                    @click.stop="fetchMeta(a.id)"
                  >
                    <i class="fa-solid fa-arrows-rotate"></i>
                  </button>
                </div>
              </td>
              <td>
                <span :class="statusBadge(a.authStatus)">{{
                  t(`accounts.status.${a.authStatus}`)
                }}</span>
                <span
                  v-if="spamCheckLoading.has(a.id)"
                  class="badge badge-grey"
                  style="margin-left: 6px"
                >
                  <i
                    class="fa-solid fa-spinner fa-spin"
                    style="margin-right: 3px"
                  ></i
                  >{{ t("accounts.spamChecking") }}
                </span>
                <span
                  v-else-if="spamStatuses.get(a.id)"
                  :class="spamBadgeClass(spamStatuses.get(a.id)!.spamStatus)"
                  :title="spamStatuses.get(a.id)!.rawMessage"
                  style="margin-left: 6px; cursor: help"
                >
                  <i
                    class="fa-solid fa-shield-halved"
                    style="margin-right: 3px"
                  ></i
                  >{{
                    t(`accounts.spam.${spamStatuses.get(a.id)!.spamStatus}`)
                  }}
                </span>
              </td>
              <td :class="extraColClass" style="max-width: 220px; white-space: pre-wrap; word-break: break-word">
                <div
                  v-if="accountExtraInfo(a).length"
                  style="display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px"
                >
                  <span
                    v-for="b in accountExtraInfo(a)"
                    :key="b.label"
                    class="badge"
                    :class="b.cls"
                    style="font-size: 10px"
                    >{{ b.label }}</span
                  >
                </div>
                <span v-if="a.notes">{{ a.notes }}</span>
              </td>
              <td class="col-hide-mobile">{{ fmtDate(a.createdAt) }}</td>
              <td @click.stop>
                <!-- desktop: icon buttons -->
                <div class="actions hide-mobile">
                  <button
                    v-if="a.authStatus !== 'authenticated'"
                    class="btn btn-sm btn-primary btn-icon"
                    :title="t('accounts.authenticate')"
                    @click="openAuth(a)"
                  >
                    <i class="fa-solid fa-key"></i>
                  </button>
                  <button
                    v-if="a.authStatus === 'authenticated'"
                    class="btn btn-sm btn-ghost btn-icon"
                    :title="t('accounts.checkStatus')"
                    @click="openCheckStatus(a)"
                  >
                    <i class="fa-solid fa-circle-info"></i>
                  </button>
                  <button
                    class="btn btn-sm btn-ghost btn-icon"
                    :title="
                      a.disabled
                        ? t('accounts.enableAccount')
                        : t('accounts.disableAccount')
                    "
                    @click="toggleDisabled(a)"
                  >
                    <i
                      :class="
                        a.disabled
                          ? 'fa-solid fa-circle-play'
                          : 'fa-solid fa-ban'
                      "
                    ></i>
                  </button>
                  <button
                    class="btn btn-sm btn-ghost btn-icon"
                    :title="t('common.edit')"
                    @click="openEdit(a)"
                  >
                    <i class="fa-solid fa-pen"></i>
                  </button>
                  <button
                    class="btn btn-sm btn-danger btn-icon"
                    :title="t('common.delete')"
                    @click="remove(a.id)"
                  >
                    <i class="fa-solid fa-trash"></i>
                  </button>
                </div>
                <!-- mobile: ... opens action sheet -->
                <button
                  class="btn btn-sm btn-ghost btn-icon show-mobile"
                  @click="actionMenuAccount = a"
                >
                  <i class="fa-solid fa-ellipsis-vertical"></i>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Bulk notes modal -->
    <div v-if="showBulkNotes" class="modal-backdrop">
      <div class="modal" style="max-width: 420px">
        <h3 class="modal-title">
          {{ t("accounts.bulkNotesTitle") }} ({{ selectedIds.size }})
        </h3>
        <div class="form-group">
          <label class="form-label">{{ t("accounts.labelNotes") }}</label>
          <textarea
            v-model="bulkNotesText"
            class="form-input"
            rows="4"
            :placeholder="t('accounts.notesPlaceholder')"
            style="resize: vertical"
          ></textarea>
        </div>
        <div class="modal-actions">
          <button
            class="btn btn-ghost"
            :disabled="bulkNotesSaving"
            @click="showBulkNotes = false"
          >
            {{ t("common.cancel") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="bulkNotesSaving"
            @click="saveBulkNotes"
          >
            {{ bulkNotesSaving ? t("common.saving") : t("common.save") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Bulk rename modal -->
    <div v-if="showBulkRename" class="modal-backdrop">
      <div class="modal" style="max-width: 460px">
        <h3 class="modal-title">
          {{ t("accounts.bulkRename.title") }} ({{ bulkRenameTargets.length }})
        </h3>
        <div class="bulk-add-options-row">
          <div class="form-group" style="flex: 2">
            <label class="form-label">{{
              t("accounts.bulkRename.formatLabel")
            }}</label>
            <input v-model="bulkRenameForm.format" class="form-input" />
            <div class="form-hint">{{ t("accounts.bulkRename.formatHint") }}</div>
          </div>
        </div>
        <div class="bulk-add-options-row">
          <div class="form-group">
            <label class="form-label">{{
              t("accounts.bulkRename.startLabel")
            }}</label>
            <input
              v-model.number="bulkRenameForm.startIndex"
              type="number"
              class="form-input"
            />
          </div>
          <div class="form-group">
            <label class="form-label">{{
              t("accounts.bulkRename.digitsLabel")
            }}</label>
            <input
              v-model.number="bulkRenameForm.indexDigits"
              type="number"
              min="0"
              max="9"
              class="form-input"
            />
            <div class="form-hint">{{ t("accounts.bulkRename.digitsHint") }}</div>
          </div>
        </div>
        <div v-if="bulkRenamePreview.length" class="form-group">
          <label class="form-label">{{
            t("accounts.bulkRename.previewLabel")
          }}</label>
          <div class="bulk-rename-preview">
            <div
              v-for="(p, i) in bulkRenamePreview"
              :key="i"
              class="bulk-rename-preview-row"
            >
              <span class="bulk-rename-old">{{ p.old }}</span>
              <i class="fa-solid fa-arrow-right"></i>
              <span class="bulk-rename-new">{{ p.next }}</span>
            </div>
            <div v-if="bulkRenameTargets.length > bulkRenamePreview.length" class="form-hint">
              …{{ bulkRenameTargets.length - bulkRenamePreview.length }}
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button
            class="btn btn-ghost"
            :disabled="bulkRenameSaving"
            @click="showBulkRename = false"
          >
            {{ t("common.cancel") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="bulkRenameSaving || !bulkRenameTargets.length"
            @click="saveBulkRename"
          >
            {{ bulkRenameSaving ? t("common.saving") : t("common.save") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Export warning modal -->
    <div v-if="showExportWarn" class="modal-backdrop">
      <div class="modal" style="max-width: 460px">
        <h3 class="modal-title">
          <i
            class="fa-solid fa-triangle-exclamation"
            style="color: #f59e0b; margin-right: 8px"
          ></i
          >{{ t("accounts.exportWarnTitle") }}
        </h3>
        <div class="warn-box">{{ t("accounts.exportWarnBody") }}</div>
        <p style="font-size: 13px; color: #555; margin-top: 12px">
          {{
            selectedIds.size > 0
              ? locale === "zh"
                ? `将导出 ${selectedIds.size} 个账户`
                : `Exporting ${selectedIds.size} account(s)`
              : locale === "zh"
                ? `将导出全部 ${total} 个账户`
                : `Exporting all ${total} account(s)`
          }}
        </p>
        <div class="form-group" style="margin-top: 12px">
          <label class="form-label">{{
            t("accounts.exportSecretLabel")
          }}</label>
          <div class="input-with-toggle">
            <input
              v-model="exportSecret"
              :type="showExportSecret ? 'text' : 'password'"
              class="form-input"
              :placeholder="t('accounts.exportSecretPlaceholder')"
              autocomplete="new-password"
            />
            <button
              type="button"
              class="toggle-secret-btn"
              @click="showExportSecret = !showExportSecret"
            >
              <i
                :class="
                  showExportSecret ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'
                "
              ></i>
            </button>
          </div>
          <p style="font-size: 11px; color: #888; margin: 4px 0 0">
            {{ t("accounts.exportSecretHint") }}
          </p>
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" @click="showExportWarn = false">
            <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
          </button>
          <button class="btn btn-primary" @click="confirmExport">
            <i class="fa-solid fa-download"></i> {{ t("common.download") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Import modal -->
    <div v-if="showImport" class="modal-backdrop">
      <div class="modal" style="max-width: 480px">
        <h3 class="modal-title">{{ t("accounts.importTitle") }}</h3>
        <div class="warn-box">{{ t("accounts.importWarnBody") }}</div>
        <div class="form-group" style="margin-top: 16px">
          <label class="form-label">{{ t("accounts.importFileLabel") }}</label>
          <input
            ref="importFileEl"
            type="file"
            accept=".json,application/json"
            class="form-input"
            @change="onImportFile"
          />
        </div>
        <div v-if="importFileEncrypted" class="form-group">
          <label class="form-label">{{
            t("accounts.importSecretLabel")
          }}</label>
          <div class="input-with-toggle">
            <input
              v-model="importSecret"
              :type="showImportSecret ? 'text' : 'password'"
              class="form-input"
              :placeholder="t('accounts.importSecretPlaceholder')"
              autocomplete="current-password"
            />
            <button
              type="button"
              class="toggle-secret-btn"
              @click="showImportSecret = !showImportSecret"
            >
              <i
                :class="
                  showImportSecret ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'
                "
              ></i>
            </button>
          </div>
        </div>
        <div class="form-group" style="margin-top: 12px">
          <label class="form-check">
            <input type="checkbox" v-model="importForceReauth" />
            <span>{{ t("accounts.forceReauthLabel") }}</span>
          </label>
          <div class="form-hint">{{ t("accounts.forceReauthHint") }}</div>
          <div
            v-if="!importForceReauth"
            class="warn-box"
            style="margin-top: 8px"
          >
            {{ t("accounts.forceReauthRisk") }}
          </div>
        </div>
        <div v-if="importError" class="error-msg">{{ importError }}</div>
        <div v-if="importResult" class="success-msg">{{ importResult }}</div>
        <div class="modal-footer">
          <button class="btn btn-ghost" @click="showImport = false">
            <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!importReady || importBusy"
            @click="doImport"
          >
            <i class="fa-solid fa-file-import"></i>
            {{
              importBusy ? t("accounts.importDoing") : t("accounts.importBtn")
            }}
          </button>
        </div>
      </div>
    </div>

    <!-- Add / Edit modal -->
    <div v-if="showForm" class="modal-backdrop">
      <div class="modal">
        <h3 class="modal-title">
          {{ t(editTarget ? "accounts.editTitle" : "accounts.addTitle") }}
        </h3>

        <div class="modal-body">
        <div>
          <div v-if="formError" class="error-msg">{{ formError }}</div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelName") }}</label>
            <input
              v-model.trim="form.name"
              class="form-input"
              placeholder="e.g. My Account"
            />
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelPhone") }}</label>
            <div class="phone-input-wrap">
              <input
                v-model.trim="form.phoneNumber"
                :type="showFormPhone ? 'text' : 'password'"
                class="form-input"
                autocomplete="off"
                placeholder="+61412345678"
              />
              <button
                type="button"
                class="btn btn-ghost btn-sm phone-input-toggle"
                :title="
                  showFormPhone
                    ? (locale === 'zh' ? '隐藏手机号' : 'Hide phone')
                    : (locale === 'zh' ? '显示手机号' : 'Show phone')
                "
                @click="showFormPhone = !showFormPhone"
              >
                <i
                  :class="
                    showFormPhone
                      ? 'fa-regular fa-eye-slash'
                      : 'fa-regular fa-eye'
                  "
                ></i>
              </button>
            </div>
          </div>
          <div class="form-group" style="max-width: 140px">
            <label class="form-label">
              {{
                hasGlobalTgCreds
                  ? t("accounts.apiIdOptional")
                  : t("accounts.labelApiId")
              }}
            </label>
            <input v-model.trim="form.apiId" class="form-input" type="number" />
          </div>
          <div class="form-group">
            <label class="form-label">
              {{
                hasGlobalTgCreds
                  ? t("accounts.apiHashOptional")
                  : t("accounts.labelApiHash")
              }}
            </label>
            <input
              v-model.trim="form.apiHash"
              class="form-input"
              :placeholder="
                hasGlobalTgCreds ? t('accounts.apiHashOptional') : '32-char hex'
              "
              style="font-family: monospace"
            />
          </div>
          <p
            v-if="hasGlobalTgCreds"
            style="
              font-size: 12px;
              color: #2ec4b6;
              margin-top: -8px;
              margin-bottom: 14px;
            "
          >
            <i class="fa-solid fa-circle-info" style="margin-right: 4px"></i
            >{{ t("accounts.apiOptionalHint") }}
          </p>
          <p
            v-else
            style="
              font-size: 12px;
              color: #888;
              margin-top: -8px;
              margin-bottom: 14px;
            "
          >
            {{ t("accounts.apiHint") }}
            <a href="https://my.telegram.org/apps" target="_blank"
              >my.telegram.org/apps</a
            >
          </p>
          <div v-if="proxiesList.length" class="form-group">
            <label class="form-label">{{ t("accounts.labelProxy") }}</label>
            <select v-model="form.proxyId" class="form-select">
              <option value="">{{ t("accounts.proxyNone") }}</option>
              <option v-for="p in proxiesList" :key="p.id" :value="p.id">
                {{ p.name }}
              </option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelAppClient") }}</label>
            <select v-model="form.appClientId" class="form-select">
              <option value="">
                {{
                  tgClientMode === "random"
                    ? t("accounts.appClientRandom")
                    : `${t("accounts.appClientDefault")}${defaultClientName ? ` (${defaultClientName})` : ""}`
                }}
              </option>
              <option v-for="c in appClientsList" :key="c.id" :value="c.id">
                {{ c.name }}
              </option>
            </select>
            <div v-if="deviceModelPreview" class="device-model-preview-form">
              <i class="fa-solid fa-mobile-screen"></i>
              <span class="dmp-label"
                >{{ t("accounts.deviceModelPreview") }}:</span
              >
              <span class="dmp-value">{{ deviceModelPreview }}</span>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelNotes") }}</label>
            <textarea
              v-model="form.notes"
              class="form-input"
              rows="3"
              :placeholder="t('accounts.notesPlaceholder')"
              style="resize: vertical"
            ></textarea>
          </div>
        </div>

        </div>

        <div class="modal-footer">
          <button class="btn btn-ghost" @click="showForm = false">
            <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
          </button>
            <button
              v-if="editTarget && editTarget.authStatus !== 'unauthenticated'"
              class="btn btn-danger"
              :disabled="forceReauthBusy"
              @click="doForceReauth"
              style="margin-right: auto"
            >
              <i class="fa-solid fa-rotate-right"></i>
              {{
                forceReauthBusy ? t("common.saving") : t("accounts.forceReauth")
              }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="saving"
              @click="saveAccount"
            >
              <i class="fa-solid fa-floppy-disk"></i>
              {{ saving ? t("common.saving") : t("common.save") }}
            </button>
        </div>
      </div>
    </div>

    <!-- Account status modal -->
    <div v-if="showStatus" class="modal-backdrop">
      <div class="modal" style="width: 420px">
        <h3 class="modal-title">
          {{ t("accounts.checkStatusTitle") }} — {{ statusTarget?.name }}
        </h3>
        <div class="modal-body">
          <div
            v-if="statusChecking"
            style="text-align: center; padding: 24px 0; color: #888"
          >
            <i class="fa-solid fa-spinner fa-spin"></i>
            {{ t("accounts.checking") }}
          </div>
          <div v-else-if="statusError" class="error-msg">{{ statusError }}</div>
          <template v-else-if="statusResult">
            <div class="status-row">
              <span class="status-label">{{ t("accounts.colStatus") }}</span>
              <span v-if="statusResult.isDeleted" class="badge badge-red">{{
                t("accounts.statusDeleted")
              }}</span>
              <span
                v-else-if="statusResult.isRestricted"
                class="badge badge-orange"
                >{{ t("accounts.statusRestricted") }}</span
              >
              <span v-else class="badge badge-green">{{
                t("accounts.statusActive")
              }}</span>
            </div>
            <div
              v-if="statusResult.firstName || statusResult.lastName"
              class="status-row"
            >
              <span class="status-label">{{
                t("accounts.statusDisplayName")
              }}</span>
              <span>{{
                [statusResult.firstName, statusResult.lastName]
                  .filter(Boolean)
                  .join(" ")
              }}</span>
            </div>
            <div v-if="statusResult.username" class="status-row">
              <span class="status-label">{{
                t("accounts.statusUsername")
              }}</span>
              <span>@{{ statusResult.username }}</span>
            </div>
            <div v-if="statusResult.phone" class="status-row">
              <span class="status-label">{{ t("accounts.statusPhone") }}</span>
              <span>{{ maskPhone("+" + statusResult.phone) }}</span>
            </div>
            <div
              v-if="statusResult.restrictions.length"
              style="margin-top: 12px"
            >
              <div class="status-label" style="margin-bottom: 6px">
                {{ t("accounts.statusRestrictions") }}
              </div>
              <div
                v-for="r in statusResult.restrictions"
                :key="r.platform + r.reason"
                class="restriction-item"
              >
                <span class="badge badge-orange" style="margin-right: 6px">{{
                  r.platform
                }}</span>
                <span style="font-size: 12px; color: #555">{{
                  r.text || r.reason
                }}</span>
              </div>
            </div>
          </template>
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" @click="showStatus = false">
            <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Bulk add modal -->
    <div v-if="showBulkAdd" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">{{ t("accounts.bulkAdd.title") }}</h3>

        <!-- Input step -->
        <template v-if="!bulkBatch">
          <p class="bulk-add-hint">{{ t("accounts.bulkAdd.hint") }}</p>
          <div v-if="bulkAddError" class="error-msg">{{ bulkAddError }}</div>
          <div class="form-group">
            <textarea
              v-model="bulkAddText"
              class="form-input bulk-add-textarea"
              :placeholder="bulkAddPlaceholder"
              rows="12"
              spellcheck="false"
            ></textarea>
          </div>

          <div class="bulk-add-options">
            <div class="form-section-label">
              {{ t("accounts.bulkAdd.optionsTitle") }}
            </div>
            <div class="bulk-add-options-row">
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.gapLabel")
                }}</label>
                <input
                  v-model.number="bulkOptions.gapSeconds"
                  type="number"
                  min="0"
                  class="form-input"
                />
              </div>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.namePrefixLabel")
                }}</label>
                <input v-model="bulkOptions.namePrefix" class="form-input" />
              </div>
            </div>
            <div class="bulk-add-options-row">
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.maxRetriesLabel")
                }}</label>
                <input
                  v-model.number="bulkOptions.maxRetries"
                  type="number"
                  min="0"
                  class="form-input"
                />
              </div>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.retryDelayLabel")
                }}</label>
                <input
                  v-model.number="bulkOptions.retryDelaySeconds"
                  type="number"
                  min="0"
                  class="form-input"
                />
              </div>
            </div>
            <div class="bulk-add-options-row">
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.nameIndexLabel")
                }}</label>
                <select v-model="bulkOptions.nameIndexMode" class="form-select">
                  <option value="total">
                    {{ t("accounts.bulkAdd.nameIndexTotal") }}
                  </option>
                  <option value="batch">
                    {{ t("accounts.bulkAdd.nameIndexBatch") }}
                  </option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.namePadLabel")
                }}</label>
                <input
                  v-model.number="bulkOptions.namePadDigits"
                  type="number"
                  min="0"
                  max="9"
                  class="form-input"
                  :placeholder="t('accounts.bulkAdd.namePadAuto')"
                />
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkAdd.notesLabel")
              }}</label>
              <input v-model="bulkOptions.notesTemplate" class="form-input" />
              <div class="form-hint">{{ t("accounts.bulkAdd.notesHint") }}</div>
            </div>
            <div class="bulk-add-options-row">
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.devicesLabel")
                }}</label>
                <select
                  v-model="bulkOptions.deviceIds"
                  multiple
                  class="form-select bulk-add-multiselect"
                >
                  <option
                    v-for="c in appClientsList"
                    :key="c.id"
                    :value="c.id"
                  >
                    {{ c.name }}
                  </option>
                </select>
                <div class="form-hint">
                  {{ t("accounts.bulkAdd.candidateHint") }}
                </div>
              </div>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.proxiesLabel")
                }}</label>
                <select
                  v-model="bulkOptions.proxyIds"
                  multiple
                  class="form-select bulk-add-multiselect"
                >
                  <option
                    v-for="p in proxiesList"
                    :key="p.id"
                    :value="p.id"
                  >
                    {{ p.name }}
                  </option>
                </select>
                <div class="form-hint">
                  {{ t("accounts.bulkAdd.candidateHint") }}
                </div>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkAdd.apiCredsLabel")
              }}</label>
              <div
                v-for="(cred, i) in bulkApiCreds"
                :key="i"
                class="bulk-add-cred-row"
              >
                <input
                  v-model="cred.apiId"
                  type="number"
                  min="1"
                  class="form-input"
                  :placeholder="t('accounts.bulkAdd.apiIdPlaceholder')"
                />
                <input
                  v-model="cred.apiHash"
                  class="form-input bulk-add-mono"
                  :placeholder="t('accounts.bulkAdd.apiHashPlaceholder')"
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-icon"
                  :title="t('common.delete')"
                  @click="removeBulkApiCred(i)"
                >
                  <i class="fa-solid fa-xmark"></i>
                </button>
              </div>
              <div class="bulk-add-cred-actions">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  @click="addBulkApiCred"
                >
                  <i class="fa-solid fa-plus"></i>
                  {{ t("accounts.bulkAdd.apiCredAdd") }}
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  @click="bulkApiCredsPasteOpen = !bulkApiCredsPasteOpen"
                >
                  <i class="fa-solid fa-paste"></i>
                  {{ t("accounts.bulkAdd.apiCredPaste") }}
                </button>
              </div>
              <template v-if="bulkApiCredsPasteOpen">
                <textarea
                  v-model="bulkApiCredsPasteText"
                  class="form-input bulk-add-mono"
                  rows="5"
                  spellcheck="false"
                  :placeholder="t('accounts.bulkAdd.apiCredPastePlaceholder')"
                ></textarea>
                <div class="bulk-add-cred-actions">
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    :disabled="!bulkApiCredsPasteText.trim()"
                    @click="applyBulkApiCredsPaste"
                  >
                    {{ t("accounts.bulkAdd.apiCredPasteApply") }}
                  </button>
                </div>
                <div class="form-hint">
                  {{ t("accounts.bulkAdd.apiCredPasteHint") }}
                </div>
              </template>
              <div class="form-hint">{{ t("accounts.bulkAdd.apiCredsHint") }}</div>
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkAdd.twoFaModeLabel")
              }}</label>
              <select v-model="bulkOptions.twoFaMode" class="form-select">
                <option value="api">
                  {{ t("accounts.bulkAdd.twoFaFromApi") }}
                </option>
                <option value="fixed">
                  {{ t("accounts.bulkAdd.twoFaFixedMode") }}
                </option>
              </select>
            </div>
            <div v-if="bulkOptions.twoFaMode === 'fixed'" class="form-group">
              <label class="form-label">{{
                t("accounts.bulkAdd.twoFaFixedLabel")
              }}</label>
              <input
                v-model="bulkOptions.twoFaFixed"
                type="password"
                class="form-input"
                autocomplete="new-password"
              />
            </div>
            <label class="form-check">
              <input type="checkbox" v-model="bulkAdvancedRegex" />
              <span>{{ t("accounts.bulkAdd.advancedToggle") }}</span>
            </label>
            <template v-if="!bulkAdvancedRegex">
              <div class="bulk-add-options-row">
                <div class="form-group">
                  <label class="form-label">{{
                    t("accounts.bulkAdd.codeFieldLabel")
                  }}</label>
                  <input v-model="bulkOptions.codeFieldId" class="form-input" />
                </div>
                <div v-if="bulkOptions.twoFaMode === 'api'" class="form-group">
                  <label class="form-label">{{
                    t("accounts.bulkAdd.twoFaFieldLabel")
                  }}</label>
                  <input v-model="bulkOptions.twoFaFieldId" class="form-input" />
                </div>
              </div>
            </template>
            <template v-else>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.codeRegexLabel")
                }}</label>
                <input
                  v-model="bulkOptions.codeRegex"
                  class="form-input bulk-add-mono"
                />
              </div>
              <div v-if="bulkOptions.twoFaMode === 'api'" class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkAdd.twoFaRegexLabel")
                }}</label>
                <input
                  v-model="bulkOptions.twoFaRegex"
                  class="form-input bulk-add-mono"
                />
              </div>
              <div class="form-hint">{{ t("accounts.bulkAdd.regexHint") }}</div>
            </template>
          </div>

          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkAdd">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="bulkAddBusy || !bulkAddText.trim()"
              @click="startBulk"
            >
              <i class="fa-solid fa-play"></i>
              {{ t("accounts.bulkAdd.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkAdd.progressLabel") }}:
              {{ bulkDoneCount }} / {{ bulkBatch.total }}
            </span>
            <span
              v-if="bulkBatch.running"
              class="bulk-add-running"
            >
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkAdd.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkBatch.items"
              :key="item.index"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.accountName }}</strong>
                  <span class="bulk-add-phone">{{ item.phoneNumber }}</span>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkAdd.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.error"
                  class="bulk-add-item-msg bulk-add-item-error"
                >
                  {{ item.error }}
                </div>
                <div v-else-if="item.message" class="bulk-add-item-msg">
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              v-if="bulkBatch.running"
              class="btn btn-danger"
              :disabled="bulkAddBusy"
              @click="cancelBulk"
            >
              <i class="fa-solid fa-stop"></i> {{ t("accounts.bulkAdd.cancel") }}
            </button>
            <button v-else class="btn btn-primary" @click="closeBulkAdd">
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Bulk rename Telegram profile modal -->
    <div v-if="showBulkTgRename" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">
          <i class="fa-solid fa-address-card" style="margin-right: 8px"></i>
          {{ t("accounts.bulkTgRename.title") }}
        </h3>

        <!-- Config step -->
        <template v-if="!bulkTgRenameBatch">
          <div v-if="!bulkTgRenameTargets.length" class="warn-box">
            {{ t("accounts.bulkTgRename.noTargets") }}
          </div>
          <template v-else>
            <p class="bulk-add-hint">
              {{
                t("accounts.bulkTgRename.intro").replace(
                  "{n}",
                  String(bulkTgRenameTargets.length),
                )
              }}
            </p>
            <div v-if="bulkTgRenameError" class="error-msg">
              {{ bulkTgRenameError }}
            </div>
            <div class="form-group">
              <div class="bulk-tgrename-toolbar">
                <label class="form-label" style="margin: 0">{{
                  t("accounts.bulkTgRename.valuesLabel")
                }}</label>
                <button
                  class="btn btn-secondary btn-sm"
                  @click="generateBulkTgRename"
                >
                  <i class="fa-solid fa-wand-magic-sparkles"></i>
                  {{ t("accounts.bulkTgRename.generateBtn") }}
                </button>
                <button
                  class="btn btn-secondary btn-sm"
                  :disabled="bulkTgRenameAiBusy"
                  @click="generateBulkTgRenameWithAi"
                >
                  <i
                    :class="
                      bulkTgRenameAiBusy
                        ? 'fa-solid fa-spinner fa-spin'
                        : 'fa-solid fa-robot'
                    "
                  ></i>
                  {{
                    bulkTgRenameAiBusy
                      ? t("accounts.bulkTgRename.aiGenerating")
                      : t("accounts.bulkTgRename.aiGenerateBtn")
                  }}
                </button>
              </div>
              <label class="form-label" style="margin-top: 6px">{{
                t("accounts.bulkTgRename.aiHintLabel")
              }}</label>
              <input
                v-model.trim="bulkTgRenameAiHint"
                class="form-input"
                :placeholder="t('accounts.bulkTgRename.aiHintPlaceholder')"
                @keyup.enter="generateBulkTgRenameWithAi"
              />
              <label class="form-check" style="margin-top: 6px">
                <input v-model="bulkTgRenameAiSkipAbout" type="checkbox" />
                <span>{{ t("accounts.bulkTgRename.aiSkipAbout") }}</span>
              </label>
              <div class="form-hint">
                {{ t("accounts.bulkTgRename.aiHintHint") }}
              </div>
              <textarea
                v-model="bulkTgRenameText"
                class="form-input bulk-add-mono"
                rows="8"
                :placeholder="bulkTgRenamePlaceholder"
              ></textarea>
              <div class="form-hint">{{ t("accounts.bulkTgRename.hint") }}</div>
              <div class="bulk-email-preview">
                {{ t("accounts.bulkTgRename.parsedLabel") }}:
                <span
                  :class="
                    bulkTgRenameParsed.length === bulkTgRenameTargets.length
                      ? 'bulk-email-test-ok'
                      : 'bulk-email-test-fail'
                  "
                  >{{ bulkTgRenameParsed.length }} /
                  {{ bulkTgRenameTargets.length }}</span
                >
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
              <input
                v-model.number="bulkTgRenameGap"
                type="number"
                min="0"
                class="form-input"
              />
              <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
            </div>
            <div class="bulk-clean-accounts">
              <div
                v-for="(a, i) in bulkTgRenameTargets"
                :key="a.id"
                class="bulk-clean-account"
              >
                <strong>{{ a.name }}</strong>
                <span class="bulk-add-phone">{{ a.phoneNumber }}</span>
                <span v-if="bulkTgRenameParsed[i]" class="bulk-tgrename-arrow">
                  <i class="fa-solid fa-arrow-right"></i>
                  {{ bulkTgRenameParsed[i].firstName }}
                  {{ bulkTgRenameParsed[i].lastName }}
                </span>
              </div>
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkTgRename">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              v-if="bulkTgRenameTargets.length"
              class="btn btn-primary"
              :disabled="bulkTgRenameBusy || !bulkTgRenameValid"
              @click="startBulkTgRename"
            >
              <i class="fa-solid fa-address-card"></i>
              {{ t("accounts.bulkTgRename.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkTgRename.progressLabel") }}:
              {{ bulkTgRenameDoneCount }} / {{ bulkTgRenameBatch.total }}
            </span>
            <span v-if="bulkTgRenameBatch.running" class="bulk-add-running">
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkTgRename.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkTgRenameBatch.items"
              :key="item.accountId"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.accountName }}</strong>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkTgRename.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.message"
                  class="bulk-add-item-msg"
                  :class="item.status === 'failed' ? 'bulk-add-item-error' : ''"
                >
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              v-if="bulkTgRenameBatch.running"
              class="btn btn-danger"
              :disabled="bulkTgRenameBusy"
              @click="cancelBulkTgRename"
            >
              <i class="fa-solid fa-ban"></i> {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="bulkTgRenameBatch.running"
              @click="closeBulkTgRename"
            >
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Bulk change login email modal -->
    <div v-if="showBulkEmail" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">
          <i class="fa-solid fa-envelope" style="margin-right: 8px"></i>
          {{ t("accounts.bulkEmail.title") }}
        </h3>

        <!-- Config step -->
        <template v-if="!bulkEmailRunning && !bulkEmailDoneAll">
          <div v-if="!bulkEmailTargets.length" class="warn-box">
            {{ t("accounts.bulkEmail.noTargets") }}
          </div>
          <template v-else>
            <p class="bulk-add-hint">
              {{
                t("accounts.bulkEmail.intro").replace(
                  "{n}",
                  String(bulkEmailTargets.length),
                )
              }}
            </p>
            <div v-if="bulkEmailError" class="error-msg">
              {{ bulkEmailError }}
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkEmail.gmailLabel")
              }}</label>
              <input
                v-model.trim="bulkEmailForm.gmail"
                class="form-input"
                placeholder="myemail@gmail.com"
                autocomplete="off"
              />
              <div class="form-hint">
                {{ t("accounts.bulkEmail.gmailHint") }}
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkEmail.appPasswordLabel")
              }}</label>
              <input
                v-model="bulkEmailForm.appPassword"
                type="password"
                class="form-input"
                autocomplete="off"
              />
              <div class="form-hint">
                {{ t("accounts.bulkEmail.appPasswordHint") }}
              </div>
            </div>
            <div class="bulk-email-test">
              <span v-if="bulkEmailTestOk === true" class="bulk-email-test-ok">
                <i class="fa-solid fa-circle-check"></i> {{ bulkEmailTestMsg }}
              </span>
              <span
                v-else-if="bulkEmailTestOk === false"
                class="bulk-email-test-fail"
              >
                <i class="fa-solid fa-circle-xmark"></i> {{ bulkEmailTestMsg }}
              </span>
              <button
                class="btn btn-secondary btn-sm"
                :disabled="bulkEmailTesting"
                @click="testBulkEmailGmail"
              >
                <i class="fa-solid fa-plug-circle-check"></i>
                {{
                  bulkEmailTesting
                    ? t("accounts.bulkEmail.testing")
                    : t("accounts.bulkEmail.testBtn")
                }}
              </button>
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkEmail.tagLabel")
              }}</label>
              <input
                v-model.trim="bulkEmailForm.tag"
                class="form-input bulk-add-mono"
                placeholder="{phoneNum}"
              />
              <div class="form-hint">{{ t("accounts.bulkEmail.tagHint") }}</div>
              <div class="bulk-email-preview">
                {{ t("accounts.bulkEmail.previewLabel") }}:
                <span>{{ bulkEmailExample }}</span>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
              <input
                v-model.number="bulkEmailForm.gapSeconds"
                type="number"
                min="0"
                class="form-input"
              />
              <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
            </div>
            <div class="bulk-clean-accounts">
              <div
                v-for="a in bulkEmailTargets"
                :key="a.id"
                class="bulk-clean-account"
              >
                <strong>{{ a.name }}</strong>
                <span class="bulk-add-phone">{{ a.phoneNumber }}</span>
              </div>
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkEmail">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              v-if="bulkEmailTargets.length"
              class="btn btn-primary"
              :disabled="bulkEmailTestOk !== true"
              :title="
                bulkEmailTestOk !== true
                  ? t('accounts.bulkEmail.testRequired')
                  : ''
              "
              @click="startBulkEmail"
            >
              <i class="fa-solid fa-envelope"></i>
              {{ t("accounts.bulkEmail.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkEmail.progressLabel") }}:
              {{ bulkEmailDoneCount }} / {{ bulkEmailTargets.length }}
            </span>
            <span v-if="bulkEmailRunning" class="bulk-add-running">
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkEmail.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkEmailProgress"
              :key="item.id"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.name }}</strong>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkEmail.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.message"
                  class="bulk-add-item-msg"
                  :class="item.status === 'failed' ? 'bulk-add-item-error' : ''"
                >
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              class="btn btn-primary"
              :disabled="bulkEmailRunning"
              @click="closeBulkEmail"
            >
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Bulk change credential modal -->
    <div v-if="showBulkCred" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">
          <i class="fa-solid fa-user-lock" style="margin-right: 8px"></i>
          {{ t("accounts.bulkCred.title") }}
        </h3>

        <!-- Config step -->
        <template v-if="!bulkCredRunning && !bulkCredDoneAll">
          <div v-if="!bulkCredTargets.length" class="warn-box">
            {{ t("accounts.bulkCred.noTargets") }}
          </div>
          <template v-else>
            <p class="bulk-add-hint">
              {{
                t("accounts.bulkCred.intro").replace(
                  "{n}",
                  String(bulkCredTargets.length),
                )
              }}
            </p>
            <div v-if="bulkCredError" class="error-msg">{{ bulkCredError }}</div>
            <div class="form-section-label" style="margin-bottom: 12px">
              {{ t("accounts.bulkCred.twoFaSection") }}
            </div>
            <div class="form-group">
              <label class="form-label">{{
                t("accounts.bulkCred.currentPassword")
              }}</label>
              <p class="form-hint">
                {{ t("accounts.bulkCred.currentPasswordHint") }}
              </p>
              <input
                v-model="bulkCredForm.currentPassword"
                type="password"
                class="form-input"
                autocomplete="current-password"
              />
            </div>
            <div class="bulk-add-options-row">
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkCred.newPassword")
                }}</label>
                <input
                  v-model="bulkCredForm.newPassword"
                  type="password"
                  class="form-input"
                  autocomplete="new-password"
                />
              </div>
              <div class="form-group">
                <label class="form-label">{{
                  t("accounts.bulkCred.repeatPassword")
                }}</label>
                <input
                  v-model="bulkCredForm.repeatPassword"
                  type="password"
                  class="form-input"
                  autocomplete="new-password"
                />
              </div>
            </div>
            <label class="form-check" style="margin-top: 4px">
              <input type="checkbox" v-model="bulkCredForm.removeDevices" />
              <span>{{ t("accounts.bulkCred.removeDevices") }}</span>
            </label>
            <label class="form-check" style="margin-top: 10px">
              <input type="checkbox" v-model="bulkCredForm.removePasskeys" />
              <span>{{ t("accounts.bulkCred.removePasskeys") }}</span>
            </label>
            <div class="form-group" style="margin-top: 14px">
              <label class="form-label">{{
                t("accounts.bulkCred.notesAppend")
              }}</label>
              <input
                v-model="bulkCredForm.notesAppend"
                class="form-input"
                :placeholder="t('accounts.bulkCred.notesAppendPlaceholder')"
              />
              <div class="form-hint">
                {{ t("accounts.bulkCred.notesAppendHint") }}
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
              <input
                v-model.number="bulkCredForm.gapSeconds"
                type="number"
                min="0"
                class="form-input"
              />
              <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
            </div>
            <div class="bulk-clean-accounts">
              <div
                v-for="a in bulkCredTargets"
                :key="a.id"
                class="bulk-clean-account"
              >
                <strong>{{ a.name }}</strong>
                <span class="bulk-add-phone">{{ a.phoneNumber }}</span>
              </div>
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkCred">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              v-if="bulkCredTargets.length"
              class="btn btn-primary"
              @click="startBulkCred"
            >
              <i class="fa-solid fa-user-lock"></i>
              {{ t("accounts.bulkCred.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkCred.progressLabel") }}:
              {{ bulkCredDoneCount }} / {{ bulkCredTargets.length }}
            </span>
            <span v-if="bulkCredRunning" class="bulk-add-running">
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkCred.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkCredProgress"
              :key="item.id"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.name }}</strong>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkCred.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.message"
                  class="bulk-add-item-msg"
                  :class="item.status === 'failed' ? 'bulk-add-item-error' : ''"
                >
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              class="btn btn-primary"
              :disabled="bulkCredRunning"
              @click="closeBulkCred"
            >
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Bulk add passkey modal -->
    <div v-if="showBulkPasskey" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">
          <i class="fa-solid fa-key" style="margin-right: 8px"></i>
          {{ t("accounts.bulkPasskey.title") }}
        </h3>

        <!-- Config step -->
        <template v-if="!bulkPasskeyRunning && !bulkPasskeyDoneAll">
          <div v-if="!bulkPasskeyTargets.length" class="warn-box">
            {{ t("accounts.bulkPasskey.noTargets") }}
          </div>
          <template v-else>
            <p class="bulk-add-hint">
              {{
                t("accounts.bulkPasskey.intro").replace(
                  "{n}",
                  String(bulkPasskeyTargets.length),
                )
              }}
            </p>
            <div class="form-group">
              <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
              <input
                v-model.number="bulkPasskeyGapSeconds"
                type="number"
                min="0"
                class="form-input"
              />
              <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
            </div>
            <div class="bulk-clean-accounts">
              <div
                v-for="a in bulkPasskeyTargets"
                :key="a.id"
                class="bulk-clean-account"
              >
                <strong>{{ a.name }}</strong>
                <span class="bulk-add-phone">{{ a.phoneNumber }}</span>
              </div>
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkPasskey">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              v-if="bulkPasskeyTargets.length"
              class="btn btn-primary"
              @click="startBulkPasskey"
            >
              <i class="fa-solid fa-key"></i>
              {{ t("accounts.bulkPasskey.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkCred.progressLabel") }}:
              {{ bulkPasskeyDoneCount }} / {{ bulkPasskeyTargets.length }}
            </span>
            <span v-if="bulkPasskeyRunning" class="bulk-add-running">
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkCred.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkPasskeyProgress"
              :key="item.id"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.name }}</strong>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkCred.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.message"
                  class="bulk-add-item-msg"
                  :class="item.status === 'failed' ? 'bulk-add-item-error' : ''"
                >
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              class="btn btn-primary"
              :disabled="bulkPasskeyRunning"
              @click="closeBulkPasskey"
            >
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Bulk spam-check modal -->
    <div v-if="showBulkSpam" class="modal-backdrop">
      <div class="modal">
        <h3 class="modal-title">
          <i class="fa-solid fa-user-shield" style="margin-right: 8px"></i>
          {{ t("accounts.checkSpamSelected") }}
        </h3>
        <div v-if="!bulkSpamTargetCount" class="warn-box">
          {{ t("accounts.bulkClean.noTargets") }}
        </div>
        <template v-else>
          <p class="bulk-add-hint">
            {{
              t("accounts.bulkSpam.intro").replace(
                "{n}",
                String(bulkSpamTargetCount),
              )
            }}
          </p>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
            <input
              v-model.number="spamBulkGapSeconds"
              type="number"
              min="0"
              class="form-input"
            />
            <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
          </div>
        </template>
        <div class="modal-footer">
          <button class="btn btn-ghost" @click="showBulkSpam = false">
            <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
          </button>
          <button
            v-if="bulkSpamTargetCount"
            class="btn btn-primary"
            :disabled="spamBulkRunning"
            @click="startBulkSpamCheck"
          >
            <i class="fa-solid fa-user-shield"></i>
            {{ t("accounts.bulkSpam.start") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Bulk fetch attributes modal -->
    <div v-if="showBulkFetch" class="modal-backdrop">
      <div class="modal modal-lg">
        <h3 class="modal-title">
          <i class="fa-solid fa-arrows-rotate" style="margin-right: 8px"></i>
          {{ t("accounts.bulkFetch.title") }}
        </h3>

        <!-- Confirm step -->
        <template v-if="!bulkFetchRunning && !bulkFetchDoneAll">
          <div v-if="!bulkFetchTargets.length" class="warn-box">
            {{ t("accounts.bulkFetch.noTargets") }}
          </div>
          <template v-else>
            <div class="warn-box">
              {{
                t("accounts.bulkFetch.intro").replace(
                  "{n}",
                  String(bulkFetchTargets.length),
                )
              }}
            </div>
            <div class="bulk-clean-accounts">
              <div
                v-for="a in bulkFetchTargets"
                :key="a.id"
                class="bulk-clean-account"
              >
                <strong>{{ a.name }}</strong>
                <span class="bulk-add-phone">{{ a.phoneNumber }}</span>
              </div>
            </div>
            <div class="form-group" style="margin-top: 12px">
              <label class="form-label">{{ t("accounts.bulkGap.label") }}</label>
              <input
                v-model.number="bulkFetchGapSeconds"
                type="number"
                min="0"
                class="form-input"
              />
              <div class="form-hint">{{ t("accounts.bulkGap.hint") }}</div>
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeBulkFetch">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              v-if="bulkFetchTargets.length"
              class="btn btn-primary"
              @click="startBulkFetch"
            >
              <i class="fa-solid fa-arrows-rotate"></i>
              {{ t("accounts.bulkFetch.start") }}
            </button>
          </div>
        </template>

        <!-- Progress step -->
        <template v-else>
          <div class="bulk-add-progress-head">
            <span>
              {{ t("accounts.bulkFetch.progressLabel") }}:
              {{ bulkFetchDoneCount }} / {{ bulkFetchTargets.length }}
            </span>
            <span v-if="bulkFetchRunning" class="bulk-add-running">
              <i class="fa-solid fa-spinner fa-spin"></i>
              {{ t("accounts.bulkFetch.running") }}
            </span>
            <span v-else class="bulk-add-finished">
              <i class="fa-solid fa-circle-check"></i>
              {{ t("accounts.bulkAdd.finished") }}
            </span>
          </div>
          <div class="bulk-add-list">
            <div
              v-for="item in bulkFetchProgress"
              :key="item.id"
              class="bulk-add-item"
            >
              <span
                class="bulk-add-status-dot"
                :class="`status-${item.status}`"
              ></span>
              <div class="bulk-add-item-body">
                <div class="bulk-add-item-top">
                  <strong>{{ item.name }}</strong>
                  <span class="bulk-add-item-status">
                    {{ t(`accounts.bulkFetch.status.${item.status}`) }}
                  </span>
                </div>
                <div
                  v-if="item.message"
                  class="bulk-add-item-msg"
                  :class="item.status === 'failed' ? 'bulk-add-item-error' : ''"
                >
                  {{ item.message }}
                </div>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button
              class="btn btn-primary"
              :disabled="bulkFetchRunning"
              @click="closeBulkFetch"
            >
              <i class="fa-solid fa-check"></i> {{ t("common.close") }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- Auth modal -->
    <div v-if="showAuth" class="modal-backdrop">
      <div class="modal">
        <h3 class="modal-title">
          {{ t("accounts.authTitle") }} — {{ authTarget?.name }}
        </h3>
        <div v-if="authError" class="error-msg">{{ authError }}</div>

        <!-- Step: request code / start login -->
        <div v-if="authStep === 'idle'">
          <template v-if="authTarget?.hasBembyPasskey">
            <p
              v-if="authBusy"
              style="color: #666; margin-bottom: 16px; font-size: 13px"
            >
              <i class="fa-solid fa-spinner fa-spin" style="margin-right: 6px"></i>
              {{ t("accounts.authPasskeyProgress") }}
            </p>
            <button
              v-else
              class="btn btn-primary"
              @click="sendCode"
            >
              <i class="fa-solid fa-key"></i>
              {{ t("accounts.loginPasskey") }}
            </button>
          </template>
          <template v-else>
            <p style="color: #666; margin-bottom: 16px; font-size: 13px">
              {{ t("accounts.authHint") }}
              <strong>{{ maskPhone(authTarget?.phoneNumber) }}</strong>
              <br />
              {{ t("accounts.authCodeDeliveryHint") }}
            </p>
            <button
              class="btn btn-primary"
              :disabled="authBusy"
              @click="sendCode"
            >
              <i class="fa-solid fa-paper-plane"></i>
              {{ authBusy ? t("accounts.sending") : t("accounts.sendCode") }}
            </button>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeAuth">
              {{ t("common.cancel") }}
            </button>
            <button class="btn btn-primary" :disabled="authBusy" @click="startQrAuth">
              <i class="fa-solid fa-qrcode"></i> {{ t("accounts.qrAuth.login") }}
            </button>
          </div>
        </div>

        <div v-else-if="authStep === 'qr'">
          <p v-if="qrLoading" role="status">{{ t("accounts.qrAuth.generating") }}</p>
          <template v-else-if="qrUrl">
            <p>{{ t("accounts.qrAuth.instructions") }}</p>
            <div class="auth-qr-code">
              <QrcodeVue :value="qrUrl" :size="216" :margin="4" :aria-label="t('accounts.qrAuth.login')" />
            </div>
          </template>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeAuth">{{ t("common.cancel") }}</button>
            <button v-if="!qrLoading && !qrUrl" class="btn btn-primary" @click="startQrAuth">
              {{ t("accounts.qrAuth.retry") }}
            </button>
          </div>
        </div>

        <!-- Step: enter OTP -->
        <div v-else-if="authStep === 'code'">
          <div v-if="isCodeViaApp" class="info-box" style="margin-bottom: 14px">
            <i class="fa-brands fa-telegram" style="margin-right: 6px"></i>
            {{ t("accounts.codeViaApp") }}
            <button
              class="btn btn-sm btn-ghost"
              style="margin-left: 8px"
              :disabled="resendBusy"
              @click="resendCode"
            >
              {{ resendBusy ? "..." : t("accounts.resendCode") }}
            </button>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelCode") }}</label>
            <input
              v-model.trim="authCode"
              class="form-input"
              placeholder="12345"
              autofocus
            />
          </div>
          <p class="code-hint-note">{{ t("accounts.codeNoReceiveHint") }}</p>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeAuth">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="authBusy"
              @click="verifyCode"
            >
              <i class="fa-solid fa-check"></i>
              {{ authBusy ? t("accounts.verifying") : t("accounts.verify") }}
            </button>
          </div>
        </div>

        <!-- Step: 2FA password -->
        <div v-else-if="authStep === '2fa'">
          <div v-if="authViaPasskey" class="info-box" style="margin-bottom: 14px">
            <i class="fa-solid fa-key" style="margin-right: 6px"></i>
            {{ t("accounts.authPasskeyOk") }}
          </div>
          <div class="form-group">
            <label class="form-label">{{ t("accounts.labelTwoFa") }}</label>
            <input
              v-model="authPassword"
              class="form-input"
              type="password"
              autofocus
            />
          </div>
          <div class="modal-footer">
            <button class="btn btn-ghost" @click="closeAuth">
              <i class="fa-solid fa-xmark"></i> {{ t("common.cancel") }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="authBusy"
              @click="verify2fa"
            >
              <i class="fa-solid fa-check"></i>
              {{ authBusy ? t("accounts.verifying") : t("accounts.submit") }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Mobile action sheet -->
    <div
      v-if="actionMenuAccount"
      class="action-sheet-backdrop"
      @click="actionMenuAccount = null"
    >
      <div class="action-sheet" @click.stop>
        <div class="action-sheet-header">{{ actionMenuAccount.name }}</div>
        <button
          v-if="actionMenuAccount.authStatus !== 'authenticated'"
          class="action-sheet-btn"
          @click="
            openAuth(actionMenuAccount);
            actionMenuAccount = null;
          "
        >
          <i class="fa-solid fa-key"></i> {{ t("accounts.authenticate") }}
        </button>
        <button
          v-if="actionMenuAccount.authStatus === 'authenticated'"
          class="action-sheet-btn"
          @click="
            openCheckStatus(actionMenuAccount);
            actionMenuAccount = null;
          "
        >
          <i class="fa-solid fa-circle-info"></i>
          {{ t("accounts.checkStatus") }}
        </button>
        <button
          v-if="actionMenuAccount.authStatus === 'authenticated'"
          class="action-sheet-btn"
          :disabled="metaLoading.has(actionMenuAccount.id)"
          @click="
            fetchMeta(actionMenuAccount.id);
            actionMenuAccount = null;
          "
        >
          <i class="fa-solid fa-arrows-rotate"></i>
          {{ t("accounts.colTgName") }}
        </button>
        <button
          class="action-sheet-btn"
          @click="
            toggleDisabled(actionMenuAccount);
            actionMenuAccount = null;
          "
        >
          <i
            :class="
              actionMenuAccount.disabled
                ? 'fa-solid fa-circle-play'
                : 'fa-solid fa-ban'
            "
          ></i>
          {{
            actionMenuAccount.disabled
              ? t("accounts.enableAccount")
              : t("accounts.disableAccount")
          }}
        </button>
        <button
          class="action-sheet-btn"
          @click="
            openEdit(actionMenuAccount);
            actionMenuAccount = null;
          "
        >
          <i class="fa-solid fa-pen"></i> {{ t("common.edit") }}
        </button>
        <button
          class="action-sheet-btn danger"
          @click="
            remove(actionMenuAccount.id);
            actionMenuAccount = null;
          "
        >
          <i class="fa-solid fa-trash"></i> {{ t("common.delete") }}
        </button>
        <div class="action-sheet-divider"></div>
        <button
          class="action-sheet-btn action-sheet-cancel"
          @click="actionMenuAccount = null"
        >
          {{ t("common.cancel") }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch } from "vue";
import QrcodeVue from "qrcode.vue";
import {
  accountsApi,
  settingsApi,
  type Account,
  type QrAuthStep,
  type Proxy,
  type TgAppClient,
  type TgAccountStatus,
  type TgSpamStatus,
  type BulkAddBatch,
  type BulkAddOptions,
  type BulkProfileBatch,
  type BulkProfileEntry,
} from "../api/client";
import { t, locale } from "../i18n";
import { usePersistedRef } from "../composables/usePersistedRef";
import { phoneCountry } from "../utils/phoneCountry";
import { debounce } from "../composables/useDebounce";
import PaginationBar from "../components/PaginationBar.vue";

const accounts = ref<Account[]>([]);

// ── Search and pagination state ───────────────────────────────────────────────
const page = ref(1);
const total = ref(0);
const pageSize = usePersistedRef<number>("bemby:accounts:pageSize", 25);
const searchText = usePersistedRef<string>("bemby:accounts:search", "");

// Column sort; empty key = manual drag order (backend default)
const sortKey = usePersistedRef<string>("bemby:accounts:sortKey", "");
const sortDir = usePersistedRef<"asc" | "desc">("bemby:accounts:sortDir", "asc");

// Cycle a column through asc -> desc -> manual order
function sortBy(key: string) {
  if (sortKey.value !== key) {
    sortKey.value = key;
    sortDir.value = "asc";
  } else if (sortDir.value === "asc") {
    sortDir.value = "desc";
  } else {
    sortKey.value = "";
  }
}

function sortIcon(key: string) {
  if (sortKey.value !== key) return "fa-solid fa-sort sort-ind sort-ind-dim";
  return sortDir.value === "asc"
    ? "fa-solid fa-sort-up sort-ind"
    : "fa-solid fa-sort-down sort-ind";
}

// Set while load() itself steps the page back, to avoid a duplicate fetch
let skipPageWatch = false;
watch([page, pageSize], () => {
  if (skipPageWatch) {
    skipPageWatch = false;
    return;
  }
  load();
});

const debouncedSearch = debounce(() => {
  if (page.value !== 1) page.value = 1;
  else load();
}, 300);
watch(searchText, () => debouncedSearch());

watch([sortKey, sortDir], () => {
  if (page.value !== 1) page.value = 1;
  else load();
});

// ── Drag-and-drop reorder state ───────────────────────────────────────────────
const dragSrcIdx = ref<number | null>(null);
const dragOverIdx = ref<number | null>(null);

function onDragStart(idx: number, e: DragEvent) {
  // Reordering a filtered/sorted subset is misleading; disabled in those modes
  if (searchText.value.trim() || sortKey.value) {
    e.preventDefault();
    return;
  }
  dragSrcIdx.value = idx;
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
}

async function onDrop(targetIdx: number) {
  const src = dragSrcIdx.value;
  dragSrcIdx.value = null;
  dragOverIdx.value = null;
  if (src === null || src === targetIdx) return;
  const arr = [...accounts.value];
  const [moved] = arr.splice(src, 1);
  arr.splice(targetIdx, 0, moved);
  accounts.value = arr;
  // Offset by the page start so within-page reorder keeps the global order
  const base = (page.value - 1) * pageSize.value;
  await accountsApi.reorder(
    arr.map((a, i) => ({ id: a.id, sortOrder: base + i })),
  );
}
const settings = ref<{
  proxies?: string;
  tg_app_clients?: string;
  tg_client_mode?: string;
  default_tg_api_id?: string;
  default_tg_api_hash?: string;
  bulk_account_management?: string;
} | null>(null);

const bulkMgmtEnabled = computed(
  () => settings.value?.bulk_account_management === "true",
);

const hasGlobalTgCreds = computed(
  () =>
    !!Number(settings.value?.default_tg_api_id) &&
    !!settings.value?.default_tg_api_hash,
);

const proxiesList = computed<Proxy[]>(() => {
  try {
    return JSON.parse(settings.value?.proxies ?? "[]");
  } catch {
    return [];
  }
});

const appClientsList = computed<TgAppClient[]>(() => {
  try {
    return JSON.parse(settings.value?.tg_app_clients ?? "[]");
  } catch {
    return [];
  }
});

const tgClientMode = computed(
  () => settings.value?.tg_client_mode ?? "default",
);

const defaultClientName = computed(() => {
  if (tgClientMode.value === "random") return t("accounts.appClientRandom");
  return appClientsList.value.find((c) => c.isDefault)?.name ?? "";
});

// Default lengths mirror the backend expandCommand() so masked random tokens
// preview at the right width.
const RANDOM_TOKEN_LENS: Record<string, number> = {
  word: 6,
  WORD: 6,
  num: 6,
  alpha: 8,
};

// Client-side preview of a deviceModel template: named tokens are filled from
// the account being edited; random tokens are masked (their real value is
// generated and fixed per account on the server).
function previewDeviceName(template: string): string {
  const acct = editTarget.value;
  const ctx: Record<string, string> = {
    name: form.name || "",
    tgName: acct?.tgDisplayName || "",
    tgUsername: acct?.tgUsername || "",
    id: acct ? String(acct.id) : "",
  };
  return template.replace(
    /\{(\w+)(?::(\d+))?\}/g,
    (match, type: string, lenStr?: string) => {
      if (type in ctx) return ctx[type];
      if (type in RANDOM_TOKEN_LENS)
        return "•".repeat(lenStr ? parseInt(lenStr, 10) : RANDOM_TOKEN_LENS[type]);
      if (type === "uuid") return "••••••••-••••-4•••-••••-••••••••••••";
      return match;
    },
  );
}

const deviceModelPreview = computed(() => {
  // Dropdown unchanged: show the real server-resolved value for this account.
  if (!form.appClientId && editTarget.value?.resolvedDeviceModel) {
    return editTarget.value.resolvedDeviceModel;
  }
  const client = form.appClientId
    ? appClientsList.value.find((c) => c.id === form.appClientId)
    : appClientsList.value.find((c) => c.isDefault);
  return client ? previewDeviceName(client.deviceModel) : "";
});

// ── Form state ────────────────────────────────────────────────────────────────
const showForm = ref(false);
const showFormPhone = ref(true);
const revealedPhoneIds = ref(new Set<number>());

function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  const raw = phone.trim();
  if (raw.length <= 6) {
    return raw.length <= 2 ? "**" : `${raw[0]}****${raw[raw.length - 1]}`;
  }
  const keepHead = raw.startsWith("+") ? Math.min(5, raw.length - 5) : Math.min(3, raw.length - 5);
  return `${raw.slice(0, keepHead)}****${raw.slice(-4)}`;
}

function toggleRevealPhone(id: number) {
  const next = new Set(revealedPhoneIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  revealedPhoneIds.value = next;
}
const editTarget = ref<Account | null>(null);
const form = reactive({
  name: "",
  phoneNumber: "",
  apiId: "",
  apiHash: "",
  proxyId: "",
  appClientId: "",
  notes: "",
});
const formError = ref("");
const saving = ref(false);

// ── TG meta refresh (display name + username stored in DB, loaded with accounts list) ──
const metaLoading = reactive(new Set<number>());

async function fetchMeta(accountId: number) {
  if (metaLoading.has(accountId)) return;
  metaLoading.add(accountId);
  try {
    const meta = await accountsApi.refreshTgMeta(accountId);
    const idx = accounts.value.findIndex((a) => a.id === accountId);
    if (idx !== -1) {
      accounts.value[idx] = { ...accounts.value[idx], ...meta };
    }
  } catch {
  } finally {
    metaLoading.delete(accountId);
  }
}

// ── Mobile action sheet ───────────────────────────────────────────────────────
const actionMenuAccount = ref<Account | null>(null);

// ── Spam check state ──────────────────────────────────────────────────────────
const spamCheckLoading = reactive(new Set<number>());
const spamStatuses = reactive(new Map<number, TgSpamStatus>());

function spamBadgeClass(status: TgSpamStatus["spamStatus"]) {
  const map: Record<string, string> = {
    free: "badge-green",
    limited: "badge-orange",
    blocked: "badge-red",
    frozen: "badge-blue",
    unknown: "badge-grey",
  };
  return `badge ${map[status] ?? "badge-grey"}`;
}

async function checkSpam(a: Account) {
  if (spamCheckLoading.has(a.id)) return;
  spamCheckLoading.add(a.id);
  try {
    const result = await accountsApi.checkSpam(a.id);
    spamStatuses.set(a.id, result);
    // Mirror the persisted restriction flag onto the row so the Extra Info badge updates.
    const attrs = { ...(a.attributes ?? {}) };
    if (result.spamStatus === "free") delete attrs.restriction;
    else if (result.spamStatus !== "unknown") attrs.restriction = result.spamStatus;
    a.attributes = attrs;
  } catch (err: any) {
    spamStatuses.set(a.id, {
      spamStatus: "unknown",
      rawMessage: err.response?.data?.error ?? "Check failed",
    });
  } finally {
    spamCheckLoading.delete(a.id);
  }
}

const spamBulkRunning = ref(false);
const spamBulkGapSeconds = ref(30);
const showBulkSpam = ref(false);

const bulkSpamTargetCount = computed(
  () =>
    accounts.value.filter(
      (a) =>
        selectedIds.value.has(a.id) &&
        a.authStatus === "authenticated" &&
        !a.disabled,
    ).length,
);

function openBulkSpam() {
  showBulkSpam.value = true;
}

function startBulkSpamCheck() {
  showBulkSpam.value = false;
  checkSpamBulk();
}

async function checkSpamBulk() {
  if (spamBulkRunning.value) return;
  const targets = accounts.value.filter(
    (a) =>
      selectedIds.value.has(a.id) &&
      a.authStatus === "authenticated" &&
      !a.disabled,
  );
  if (!targets.length) return;
  spamBulkRunning.value = true;
  const gapMs = Math.max(0, spamBulkGapSeconds.value) * 1000;
  // Run sequentially to avoid Telegram flood limits
  for (let i = 0; i < targets.length; i++) {
    await checkSpam(targets[i]);
    if (i < targets.length - 1 && gapMs > 0) await sleep(gapMs);
  }
  spamBulkRunning.value = false;
}

// ── Bulk fetch attributes state ───────────────────────────────────────────────
// Refreshes TG meta + extra attributes (name, username, hasEmail, hasPasskey) for
// each selected authenticated account. Read-only; excludes the spam check.
type BulkFetchStatus = "pending" | "fetching" | "done" | "failed";
type BulkFetchItem = {
  id: number;
  name: string;
  status: BulkFetchStatus;
  message: string;
};

const showBulkFetch = ref(false);
const bulkFetchRunning = ref(false);
const bulkFetchDoneAll = ref(false);
const bulkFetchTargets = ref<Account[]>([]);
const bulkFetchProgress = ref<BulkFetchItem[]>([]);
const bulkFetchGapSeconds = ref(5);

const bulkFetchDoneCount = computed(
  () =>
    bulkFetchProgress.value.filter(
      (i) => i.status === "done" || i.status === "failed",
    ).length,
);

function openBulkFetch() {
  bulkFetchTargets.value = accounts.value.filter(
    (a) => selectedIds.value.has(a.id) && a.authStatus === "authenticated",
  );
  bulkFetchRunning.value = false;
  bulkFetchDoneAll.value = false;
  bulkFetchProgress.value = [];
  showBulkFetch.value = true;
}

function closeBulkFetch() {
  if (bulkFetchRunning.value) return;
  showBulkFetch.value = false;
}

async function startBulkFetch() {
  if (!bulkFetchTargets.value.length || bulkFetchRunning.value) return;
  bulkFetchProgress.value = bulkFetchTargets.value.map((a) => ({
    id: a.id,
    name: a.name,
    status: "pending",
    message: "",
  }));
  bulkFetchRunning.value = true;
  const gapMs = Math.max(0, bulkFetchGapSeconds.value) * 1000;
  const items = bulkFetchProgress.value;
  // Sequential to avoid Telegram flood limits, one account at a time
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    item.status = "fetching";
    try {
      const r = await accountsApi.fetchAttributes(item.id);
      // Replace the row so the Extra Info badges refresh immediately.
      const idx = accounts.value.findIndex((x) => x.id === item.id);
      if (idx !== -1) accounts.value[idx] = r.account;
      item.status = "done";
      item.message = r.warnings.length
        ? r.warnings.join("; ")
        : t("accounts.bulkFetch.doneMsg");
    } catch (e: any) {
      item.status = "failed";
      item.message =
        e?.response?.data?.error ?? e?.message ?? t("accounts.bulkFetch.failed");
    }
    if (i < items.length - 1 && gapMs > 0) await sleep(gapMs);
  }
  bulkFetchRunning.value = false;
  bulkFetchDoneAll.value = true;
}

// ── Status check state ────────────────────────────────────────────────────────
const showStatus = ref(false);
const statusTarget = ref<Account | null>(null);
const statusResult = ref<TgAccountStatus | null>(null);
const statusError = ref("");
const statusChecking = ref(false);

// ── Extra info column toggle (notes + additional attributes) ──────────────────
// Storage key kept as "showNotes" to preserve the user's existing preference.
const showExtra = usePersistedRef<boolean>("bemby:accounts:showNotes", true);
const extraColClass = computed(() =>
  showExtra.value ? "col-hide-mobile" : "col-hidden",
);

// Badges shown in the Extra Info column: the passkey state plus any flags Bemby has
// recorded in the account's additional_attributes bag (e.g. hasEmail).
const EXTRA_ATTR_LABELS: Record<string, string> = { hasEmail: "attrEmail" };
function accountExtraInfo(a: Account): { label: string; cls: string }[] {
  const badges: { label: string; cls: string }[] = [];
  if (a.hasBembyPasskey)
    badges.push({ label: t("accounts.attrBembyPasskey"), cls: "badge-green" });
  else if (a.hasPasskey)
    badges.push({ label: t("accounts.attrPasskey"), cls: "badge-grey" });
  const attrs = a.attributes ?? {};
  // Restriction: coloured status badge reusing the spam status labels/colours.
  if (typeof attrs.restriction === "string") {
    const colour: Record<string, string> = {
      limited: "badge-orange",
      blocked: "badge-red",
      frozen: "badge-blue",
    };
    badges.push({
      label: `${t("accounts.attrRestriction")}: ${t(`accounts.spam.${attrs.restriction}`)}`,
      cls: colour[attrs.restriction] ?? "badge-grey",
    });
  }
  for (const [key, value] of Object.entries(attrs)) {
    // Skip keys shown above and any non-primitive values (no "[object Object]").
    if (key === "hasPasskey" || key === "passkey" || key === "restriction") continue;
    if (value === false || value == null || typeof value === "object") continue;
    const base = EXTRA_ATTR_LABELS[key] ? t(`accounts.${EXTRA_ATTR_LABELS[key]}`) : key;
    badges.push({
      label: value === true ? base : `${base}: ${String(value)}`,
      cls: "badge-blue",
    });
  }
  return badges;
}

// ── Bulk notes state ──────────────────────────────────────────────────────────
const showBulkNotes = ref(false);
const bulkNotesText = ref("");
const bulkNotesSaving = ref(false);

async function openBulkNotes() {
  bulkNotesText.value = "";
  showBulkNotes.value = true;
}

async function saveBulkNotes() {
  if (!selectedIds.value.size) return;
  bulkNotesSaving.value = true;
  try {
    await accountsApi.bulkUpdateNotes(
      [...selectedIds.value],
      bulkNotesText.value || null,
    );
    await load();
    showBulkNotes.value = false;
  } finally {
    bulkNotesSaving.value = false;
  }
}

// ── Bulk rename ───────────────────────────────────────────────────────────────
const showBulkRename = ref(false);
const bulkRenameSaving = ref(false);
const bulkRenameForm = reactive({
  format: "A_{index}",
  startIndex: 1,
  indexDigits: 3,
});

// Selected accounts in their displayed order, so the running index matches
// what the user sees.
const bulkRenameTargets = computed(() =>
  accounts.value.filter((a) => selectedIds.value.has(a.id)),
);

// {index} is replaced with the (optionally zero-padded) running number.
function buildRenameName(index: number): string {
  const digits =
    Number(bulkRenameForm.indexDigits) > 0
      ? Math.floor(Number(bulkRenameForm.indexDigits))
      : 0;
  const idxStr = digits > 0 ? String(index).padStart(digits, "0") : String(index);
  return (bulkRenameForm.format || "{index}").replace(/\{index\}/g, idxStr);
}

const bulkRenamePreview = computed(() => {
  const start = Number(bulkRenameForm.startIndex) || 0;
  return bulkRenameTargets.value.slice(0, 5).map((a, i) => ({
    old: a.name,
    next: buildRenameName(start + i),
  }));
});

function openBulkRename() {
  showBulkRename.value = true;
}

async function saveBulkRename() {
  const targets = bulkRenameTargets.value;
  if (!targets.length) return;
  bulkRenameSaving.value = true;
  try {
    const start = Number(bulkRenameForm.startIndex) || 0;
    const items = targets.map((a, i) => ({
      id: a.id,
      name: buildRenameName(start + i),
    }));
    await accountsApi.bulkRename(items);
    await load();
    showBulkRename.value = false;
  } finally {
    bulkRenameSaving.value = false;
  }
}

// ── Selection state ───────────────────────────────────────────────────────────
const selectedIds = ref(new Set<number>());
const bulkMenuOpen = ref(false);
// Close the bulk-actions menu, then run the chosen action.
function runBulk(fn: () => unknown) {
  bulkMenuOpen.value = false;
  fn();
}
const allSelected = computed(
  () =>
    accounts.value.length > 0 &&
    accounts.value.every((a) => selectedIds.value.has(a.id)),
);

function toggleSelectAll() {
  if (allSelected.value) {
    selectedIds.value = new Set();
  } else {
    selectedIds.value = new Set(accounts.value.map((a) => a.id));
  }
}

// Index of the last row toggled without Shift; anchors Shift-click ranges.
let lastSelectedIdx: number | null = null;

function toggleSelect(id: number, idx: number, event?: MouseEvent) {
  // Shift-click selects the contiguous range between the anchor row and this
  // one; other modifiers/clicks toggle a single row and reset the anchor.
  if (event?.shiftKey && lastSelectedIdx !== null) {
    // Shift-click would otherwise highlight the intervening table text.
    window.getSelection?.()?.removeAllRanges();
    const next = new Set(selectedIds.value);
    const [lo, hi] = [lastSelectedIdx, idx].sort((a, b) => a - b);
    for (let i = lo; i <= hi; i++) {
      const row = accounts.value[i];
      if (row) next.add(row.id);
    }
    selectedIds.value = next;
    return;
  }
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
  lastSelectedIdx = idx;
}

// The anchor is an index into the current list, so it becomes meaningless when
// the list is replaced (search, pagination, reload, reorder) -- clear it so the
// next shift-click starts a fresh range instead of spanning stale rows.
watch(accounts, () => {
  lastSelectedIdx = null;
});

// ── Export state ──────────────────────────────────────────────────────────────
const showExportWarn = ref(false);
const exportSecret = ref("");
const showExportSecret = ref(false);

function openExportWarn() {
  exportSecret.value = "";
  showExportSecret.value = false;
  showExportWarn.value = true;
}

async function confirmExport() {
  const secret = exportSecret.value.trim() || undefined;
  if (!secret) {
    const msg =
      locale.value === "zh"
        ? "未设置加密密钥，任何持有此文件的人均可读取凭据。确定不加密导出吗？"
        : "No encryption secret set — anyone with this file can read your credentials. Export without encryption?";
    if (!confirm(msg)) return;
  }
  showExportWarn.value = false;
  const ids = selectedIds.value.size > 0 ? [...selectedIds.value] : undefined;
  const payload = await accountsApi.export(ids, secret);
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `bemby-accounts-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// ── Import state ──────────────────────────────────────────────────────────────
const showImport = ref(false);
const importFileEl = ref<HTMLInputElement | null>(null);
const importRawData = ref<unknown>(null);
const importFileEncrypted = ref(false);
const importSecret = ref("");
const showImportSecret = ref(false);
const importForceReauth = ref(true);
const importReady = computed(() => importRawData.value !== null);
const importBusy = ref(false);
const importError = ref("");
const importResult = ref("");

function openImport() {
  importRawData.value = null;
  importFileEncrypted.value = false;
  importSecret.value = "";
  showImportSecret.value = false;
  importForceReauth.value = true;
  importError.value = "";
  importResult.value = "";
  importBusy.value = false;
  showImport.value = true;
}

function onImportFile(e: Event) {
  importError.value = "";
  importResult.value = "";
  importRawData.value = null;
  importFileEncrypted.value = false;
  importSecret.value = "";
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const raw = JSON.parse(reader.result as string);
      importFileEncrypted.value = raw?.encrypted === true;
      // Also accept bare arrays for backwards compat
      importRawData.value = Array.isArray(raw) ? { accounts: raw } : raw;
    } catch {
      importError.value = t("accounts.importFailed") + ": invalid JSON format";
    }
  };
  reader.readAsText(file);
}

async function doImport() {
  if (!importRawData.value) return;
  importBusy.value = true;
  importError.value = "";
  importResult.value = "";
  try {
    const secret = importSecret.value.trim() || undefined;
    const { imported, skipped } = await accountsApi.import(
      importRawData.value,
      secret,
      importForceReauth.value,
    );
    importResult.value =
      locale.value === "zh"
        ? `导入完成：${imported} 个成功，${skipped} 个跳过（手机号已存在）`
        : `Done: ${imported} imported, ${skipped} skipped (phone already exists)`;
    importRawData.value = null;
    if (importFileEl.value) importFileEl.value.value = "";
    await load();
  } catch (err: any) {
    const code = err.response?.data?.code;
    if (code === "WRONG_SECRET") {
      importError.value = t("accounts.wrongSecret");
    } else {
      importError.value =
        t("accounts.importFailed") +
        ": " +
        (err.response?.data?.error ?? err.message);
    }
  } finally {
    importBusy.value = false;
  }
}

// ── Auth state ────────────────────────────────────────────────────────────────
const showAuth = ref(false);
const authTarget = ref<Account | null>(null);
const authStep = ref<"idle" | "code" | "2fa" | "qr">("idle");
const qrLoading = ref(false);
const qrUrl = ref("");
let qrGeneration = 0;
let qrAttempt: { accountId: number; id: string } | undefined;
let qrPollTimer: ReturnType<typeof setTimeout> | undefined;
const authCode = ref("");
const authPassword = ref("");
const authError = ref("");
const authBusy = ref(false);
const isCodeViaApp = ref(false);
const authViaPasskey = ref(false);
const resendBusy = ref(false);

// ── Bulk add state ────────────────────────────────────────────────────────────
const showBulkAdd = ref(false);
const bulkAddText = ref("");
const bulkAddError = ref("");
const bulkAddBusy = ref(false);
const bulkBatch = ref<BulkAddBatch | null>(null);
let bulkPollTimer: ReturnType<typeof setTimeout> | null = null;

// Per-batch options; defaults mirror the backend resolveConfig().
const bulkAdvancedRegex = ref(false);
const bulkOptions = reactive({
  gapSeconds: 70,
  maxRetries: 2,
  retryDelaySeconds: 300,
  namePrefix: "A_",
  nameIndexMode: "total" as "total" | "batch",
  namePadDigits: 0,
  notesTemplate: "Automatically added via {apiUrl}",
  codeFieldId: "code",
  // Defaults reproduce the field-id parsing; capture group 1 is the value.
  codeRegex: 'id="code"[^>]*value="([^"]*)"',
  twoFaMode: "api" as "api" | "fixed",
  twoFaFieldId: "pass2fa",
  twoFaRegex: 'id="pass2fa"[^>]*value="([^"]*)"',
  twoFaFixed: "",
  // Candidate device / proxy ids; empty = any configured entry.
  deviceIds: [] as string[],
  proxyIds: [] as string[],
});

// Candidate API ID/hash pairs; one is picked at random per account. Empty rows
// are dropped on submit; when none are provided the global default is used.
const bulkApiCreds = ref<{ apiId: string; apiHash: string }[]>([
  { apiId: "", apiHash: "" },
]);

function addBulkApiCred() {
  bulkApiCreds.value.push({ apiId: "", apiHash: "" });
}

function removeBulkApiCred(index: number) {
  bulkApiCreds.value.splice(index, 1);
  if (!bulkApiCreds.value.length) bulkApiCreds.value.push({ apiId: "", apiHash: "" });
}

// Paste-many box: one pair per line as "<id> <hash>" (any whitespace, comma or
// tab separates the two). Parsed rows replace the current list.
const bulkApiCredsPasteOpen = ref(false);
const bulkApiCredsPasteText = ref("");

function applyBulkApiCredsPaste() {
  const parsed = bulkApiCredsPasteText.value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [apiId, apiHash] = line.split(/[\s,\t]+/);
      return { apiId: (apiId ?? "").trim(), apiHash: (apiHash ?? "").trim() };
    })
    .filter((c) => c.apiId && c.apiHash);
  if (!parsed.length) return;
  bulkApiCreds.value = parsed;
  bulkApiCredsPasteText.value = "";
  bulkApiCredsPasteOpen.value = false;
}

const bulkAddPlaceholder =
  "+12025550143----https://example.com/getcode?id=80323dfc-9002-4083-a997-7ea29346d620\n+12025550178----https://example.com/getcode?id=0eaa294a-8d56-4aa4-bec9-6192356fadfc\n+12025550199";

const bulkDoneCount = computed(
  () =>
    bulkBatch.value?.items.filter((i) =>
      ["done", "failed", "created", "skipped"].includes(i.status),
    ).length ?? 0,
);

function openBulkAdd() {
  bulkAddText.value = "";
  bulkAddError.value = "";
  // Keep showing a batch that is still running from a previous open
  if (!bulkBatch.value?.running) bulkBatch.value = null;
  showBulkAdd.value = true;
  if (bulkBatch.value?.running) pollBulk();
}

function closeBulkAdd() {
  showBulkAdd.value = false;
  stopBulkPoll();
  if (!bulkBatch.value?.running) {
    bulkBatch.value = null;
    load();
  }
}

function stopBulkPoll() {
  if (bulkPollTimer) {
    clearTimeout(bulkPollTimer);
    bulkPollTimer = null;
  }
}

async function pollBulk() {
  stopBulkPoll();
  try {
    const batch = await accountsApi.bulkAddStatus();
    bulkBatch.value = batch;
    if (batch?.running) {
      bulkPollTimer = setTimeout(pollBulk, 2000);
    } else {
      await load();
    }
  } catch {
    bulkPollTimer = setTimeout(pollBulk, 4000);
  }
}

// Only send fields relevant to the chosen 2FA mode / advanced toggle so hidden
// values don't silently take effect.
function buildBulkOptions(): BulkAddOptions {
  const o: BulkAddOptions = {
    gapSeconds: bulkOptions.gapSeconds,
    maxRetries: bulkOptions.maxRetries,
    retryDelaySeconds: bulkOptions.retryDelaySeconds,
    namePrefix: bulkOptions.namePrefix,
    nameIndexMode: bulkOptions.nameIndexMode,
    namePadDigits: bulkOptions.namePadDigits,
    notesTemplate: bulkOptions.notesTemplate,
    codeFieldId: bulkOptions.codeFieldId,
    twoFaMode: bulkOptions.twoFaMode,
  };
  if (bulkAdvancedRegex.value) o.codeRegex = bulkOptions.codeRegex;
  if (bulkOptions.twoFaMode === "fixed") {
    o.twoFaFixed = bulkOptions.twoFaFixed;
  } else {
    o.twoFaFieldId = bulkOptions.twoFaFieldId;
    if (bulkAdvancedRegex.value) o.twoFaRegex = bulkOptions.twoFaRegex;
  }
  if (bulkOptions.deviceIds.length) o.deviceIds = [...bulkOptions.deviceIds];
  if (bulkOptions.proxyIds.length) o.proxyIds = [...bulkOptions.proxyIds];
  const creds = bulkApiCreds.value
    .map((c) => ({ apiId: Number(c.apiId), apiHash: c.apiHash.trim() }))
    .filter((c) => Number.isInteger(c.apiId) && c.apiId > 0 && !!c.apiHash);
  if (creds.length) o.apiCredentials = creds;
  return o;
}

async function startBulk() {
  bulkAddError.value = "";
  bulkAddBusy.value = true;
  try {
    bulkBatch.value = await accountsApi.bulkAdd(
      bulkAddText.value,
      buildBulkOptions(),
    );
    pollBulk();
  } catch (err: any) {
    bulkAddError.value =
      err.response?.data?.error ?? t("accounts.bulkAdd.startFailed");
  } finally {
    bulkAddBusy.value = false;
  }
}

async function cancelBulk() {
  bulkAddBusy.value = true;
  try {
    await accountsApi.bulkAddCancel();
    await pollBulk();
  } finally {
    bulkAddBusy.value = false;
  }
}

// ── Bulk rename Telegram profile state ────────────────────────────────────────
// Common names used to pre-fill sensible defaults; the user can edit or paste
// over them before running.
const TG_FIRST_NAMES = [
  "James", "John", "Robert", "Michael", "William", "David", "Richard",
  "Joseph", "Thomas", "Charles", "Daniel", "Matthew", "Anthony", "Mark",
  "Mary", "Patricia", "Jennifer", "Linda", "Elizabeth", "Barbara", "Susan",
  "Jessica", "Sarah", "Karen", "Emily", "Emma", "Olivia", "Sophia", "Grace",
  "Lucas", "Ethan", "Noah", "Liam", "Ava", "Mia", "Isla", "Leo", "Ryan",
  "Chloe", "Hannah",
];
const TG_LAST_NAMES = [
  "Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller",
  "Davis", "Wilson", "Anderson", "Taylor", "Thomas", "Moore", "Martin",
  "Lee", "Walker", "Hall", "Allen", "Young", "King", "Wright", "Scott",
  "Green", "Baker", "Adams", "Nelson", "Carter", "Mitchell", "Turner",
  "Parker",
];

function randomOf<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

const showBulkTgRename = ref(false);
const bulkTgRenameText = ref("");
const bulkTgRenameError = ref("");
const bulkTgRenameBusy = ref(false);
const bulkTgRenameAiBusy = ref(false);
const bulkTgRenameAiHint = ref("");
const bulkTgRenameAiSkipAbout = ref(false);
const bulkTgRenameGap = ref(3);
const bulkTgRenameBatch = ref<BulkProfileBatch | null>(null);
let bulkTgRenamePollTimer: ReturnType<typeof setTimeout> | null = null;

const bulkTgRenamePlaceholder =
  "John\tSmith\tHey there\nMary\tJones\t\nDavid\tBrown";

// Selected, authenticated accounts on the current page, in display order.
const bulkTgRenameTargets = computed(() =>
  accounts.value.filter(
    (a) => selectedIds.value.has(a.id) && a.authStatus === "authenticated",
  ),
);

// One line per account; fields split on tab (falling back to comma when a line
// has no tab): firstName, lastName, intro. Blank lines are ignored.
const bulkTgRenameParsed = computed(() =>
  bulkTgRenameText.value
    .split(/\r?\n/)
    .filter((l) => l.trim().length)
    .map((line) => {
      const delim = line.includes("\t") ? "\t" : ",";
      const parts = line.split(delim);
      return {
        firstName: (parts[0] ?? "").trim(),
        lastName: (parts[1] ?? "").trim(),
        about: parts.slice(2).join(delim).trim(),
      };
    }),
);

const bulkTgRenameValid = computed(
  () =>
    bulkTgRenameTargets.value.length > 0 &&
    bulkTgRenameParsed.value.length === bulkTgRenameTargets.value.length &&
    bulkTgRenameParsed.value.every((p) => p.firstName.length > 0),
);

const bulkTgRenameDoneCount = computed(
  () =>
    bulkTgRenameBatch.value?.items.filter((i) =>
      ["done", "failed"].includes(i.status),
    ).length ?? 0,
);

function generateBulkTgRename() {
  bulkTgRenameText.value = bulkTgRenameTargets.value
    .map(() => `${randomOf(TG_FIRST_NAMES)}\t${randomOf(TG_LAST_NAMES)}`)
    .join("\n");
}

// The backend does the cleaning, so whatever lands in the box already parses back into the
// same rows and sits inside Telegram's limits
async function generateBulkTgRenameWithAi() {
  const count = bulkTgRenameTargets.value.length;
  if (!count || bulkTgRenameAiBusy.value) return;
  bulkTgRenameAiBusy.value = true;
  bulkTgRenameError.value = "";
  try {
    const { profiles } = await accountsApi.bulkProfileGenerate(
      count,
      bulkTgRenameAiHint.value || undefined,
      !bulkTgRenameAiSkipAbout.value,
    );
    bulkTgRenameText.value = profiles
      .map((p) => `${p.firstName}\t${p.lastName}\t${p.about}`.replace(/\t+$/, ""))
      .join("\n");
    // Short of a row per account the operator would have to spot the mismatch themselves
    if (profiles.length < count) {
      bulkTgRenameError.value = t("accounts.bulkTgRename.aiShort")
        .replace("{n}", String(profiles.length))
        .replace("{total}", String(count));
    }
  } catch (err: any) {
    bulkTgRenameError.value =
      err.response?.data?.error ?? t("accounts.bulkTgRename.aiFailed");
  } finally {
    bulkTgRenameAiBusy.value = false;
  }
}

function openBulkTgRename() {
  bulkTgRenameError.value = "";
  // Keep showing a batch still running from a previous open
  if (!bulkTgRenameBatch.value?.running) {
    bulkTgRenameBatch.value = null;
    bulkTgRenameText.value = "";
  }
  showBulkTgRename.value = true;
  if (bulkTgRenameBatch.value?.running) pollBulkTgRename();
}

function closeBulkTgRename() {
  showBulkTgRename.value = false;
  stopBulkTgRenamePoll();
  if (!bulkTgRenameBatch.value?.running) {
    bulkTgRenameBatch.value = null;
    load();
  }
}

function stopBulkTgRenamePoll() {
  if (bulkTgRenamePollTimer) {
    clearTimeout(bulkTgRenamePollTimer);
    bulkTgRenamePollTimer = null;
  }
}

async function pollBulkTgRename() {
  stopBulkTgRenamePoll();
  try {
    const batch = await accountsApi.bulkProfileStatus();
    bulkTgRenameBatch.value = batch;
    if (batch?.running) {
      bulkTgRenamePollTimer = setTimeout(pollBulkTgRename, 1500);
    } else {
      await load();
    }
  } catch {
    bulkTgRenamePollTimer = setTimeout(pollBulkTgRename, 3000);
  }
}

async function startBulkTgRename() {
  if (!bulkTgRenameValid.value) return;
  bulkTgRenameError.value = "";
  const parsed = bulkTgRenameParsed.value;
  const entries: BulkProfileEntry[] = bulkTgRenameTargets.value.map((a, i) => ({
    accountId: a.id,
    firstName: parsed[i]?.firstName ?? "",
    lastName: parsed[i]?.lastName ?? "",
    about: parsed[i]?.about ?? "",
  }));
  bulkTgRenameBusy.value = true;
  try {
    bulkTgRenameBatch.value = await accountsApi.bulkProfile(entries, {
      gapSeconds: bulkTgRenameGap.value,
    });
    pollBulkTgRename();
  } catch (err: any) {
    bulkTgRenameError.value =
      err.response?.data?.error ?? t("accounts.bulkTgRename.startFailed");
  } finally {
    bulkTgRenameBusy.value = false;
  }
}

async function cancelBulkTgRename() {
  bulkTgRenameBusy.value = true;
  try {
    await accountsApi.bulkProfileCancel();
    await pollBulkTgRename();
  } finally {
    bulkTgRenameBusy.value = false;
  }
}

// ── Bulk change login email state ─────────────────────────────────────────────
type BulkEmailStatus = "pending" | "working" | "done" | "failed";
type BulkEmailItem = {
  id: number;
  name: string;
  status: BulkEmailStatus;
  message: string;
};

const showBulkEmail = ref(false);
const bulkEmailRunning = ref(false);
const bulkEmailDoneAll = ref(false);
const bulkEmailError = ref("");
const bulkEmailTargets = ref<Account[]>([]);
const bulkEmailProgress = ref<BulkEmailItem[]>([]);
const bulkEmailForm = reactive({
  gmail: "",
  appPassword: "",
  tag: "{phoneNum}",
  gapSeconds: 30,
});

// Delay helper; used to space out bulk requests and avoid Telegram flood limits.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const bulkEmailTesting = ref(false);
const bulkEmailTestOk = ref<boolean | null>(null);
const bulkEmailTestMsg = ref("");

const bulkEmailDoneCount = computed(
  () =>
    bulkEmailProgress.value.filter(
      (i) => i.status === "done" || i.status === "failed",
    ).length,
);

// Deterministic sample alphabets so the preview reads as a concrete example
// without flickering on every render.
const SAMPLE_ALPHABETS: Record<string, string> = {
  word: "abcdefghijklmnopqrstuvwxyz",
  WORD: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  num: "1234567890",
  alpha: "a1b2c3d4e5f6g7h8i9j0",
};

function sampleToken(alphabet: string, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet[i % alphabet.length];
  return s;
}

// Client-side preview of the expanded tag as an example: named tokens use the
// first target's data (a sample Telegram id for {tgId}); random tokens show a
// representative sample value.
function previewEmailTag(template: string): string {
  const acct = bulkEmailTargets.value[0];
  const ctx: Record<string, string> = {
    phoneNum: acct?.phoneNumber?.replace(/\D/g, "") || "{phoneNum}",
    phone: acct?.phoneNumber?.replace(/\D/g, "") || "{phone}",
    id: acct ? String(acct.id) : "{id}",
    tgId: "1234567890",
  };
  const expanded = template.replace(
    /\{(\w+)(?::(\d+))?\}/g,
    (match, type: string, lenStr?: string) => {
      if (type in ctx) return ctx[type];
      if (type in SAMPLE_ALPHABETS)
        return sampleToken(
          SAMPLE_ALPHABETS[type],
          lenStr ? parseInt(lenStr, 10) : RANDOM_TOKEN_LENS[type],
        );
      if (type === "uuid") return "3f9a2c7e-1b4d-4e8a-9c2f-6d5b8a1e0f37";
      return match;
    },
  );
  // Telegram rejects numeric tags, so digits are mapped to letters (0=a..9=j).
  return expanded.replace(/[0-9]/g, (d) => String.fromCharCode(97 + Number(d)));
}

// Preview of the full plus-address the accounts will receive.
const bulkEmailExample = computed(() => {
  const g = bulkEmailForm.gmail || "myemail@gmail.com";
  const at = g.lastIndexOf("@");
  const local = at === -1 ? g : g.slice(0, at);
  const domain = at === -1 ? "gmail.com" : g.slice(at + 1);
  const tag = previewEmailTag(bulkEmailForm.tag || "{phoneNum}");
  return `${local}+${tag}@${domain}`;
});

function openBulkEmail() {
  bulkEmailTargets.value = accounts.value.filter(
    (a) => selectedIds.value.has(a.id) && a.authStatus === "authenticated",
  );
  bulkEmailError.value = "";
  bulkEmailRunning.value = false;
  bulkEmailDoneAll.value = false;
  bulkEmailProgress.value = [];
  bulkEmailForm.gmail = "";
  bulkEmailForm.appPassword = "";
  bulkEmailForm.tag = "{phoneNum}";
  bulkEmailTesting.value = false;
  bulkEmailTestOk.value = null;
  bulkEmailTestMsg.value = "";
  showBulkEmail.value = true;
}

function closeBulkEmail() {
  if (bulkEmailRunning.value) return;
  showBulkEmail.value = false;
}

async function testBulkEmailGmail() {
  bulkEmailError.value = "";
  bulkEmailTestOk.value = null;
  bulkEmailTestMsg.value = "";
  if (!bulkEmailForm.gmail.includes("@")) {
    bulkEmailError.value = t("accounts.bulkEmail.errors.gmailRequired");
    return;
  }
  if (!bulkEmailForm.appPassword) {
    bulkEmailError.value = t("accounts.bulkEmail.errors.appPasswordRequired");
    return;
  }
  bulkEmailTesting.value = true;
  try {
    const r = await accountsApi.testGmail(
      bulkEmailForm.gmail,
      bulkEmailForm.appPassword,
    );
    bulkEmailTestOk.value = r.ok;
    bulkEmailTestMsg.value = r.ok
      ? t("accounts.bulkEmail.testOk")
      : r.error || t("accounts.bulkEmail.testFailed");
  } catch (e: any) {
    bulkEmailTestOk.value = false;
    bulkEmailTestMsg.value =
      e?.response?.data?.error ??
      e?.message ??
      t("accounts.bulkEmail.testFailed");
  } finally {
    bulkEmailTesting.value = false;
  }
}

async function startBulkEmail() {
  if (bulkEmailRunning.value) return;
  bulkEmailError.value = "";
  if (!bulkEmailForm.gmail.includes("@")) {
    bulkEmailError.value = t("accounts.bulkEmail.errors.gmailRequired");
    return;
  }
  if (!bulkEmailForm.appPassword) {
    bulkEmailError.value = t("accounts.bulkEmail.errors.appPasswordRequired");
    return;
  }
  if (bulkEmailTestOk.value !== true) {
    bulkEmailError.value = t("accounts.bulkEmail.testRequired");
    return;
  }
  if (!bulkEmailForm.tag.trim()) {
    bulkEmailError.value = t("accounts.bulkEmail.errors.tagRequired");
    return;
  }
  if (!bulkEmailTargets.value.length) return;

  bulkEmailProgress.value = bulkEmailTargets.value.map((a) => ({
    id: a.id,
    name: a.name,
    status: "pending",
    message: "",
  }));
  bulkEmailRunning.value = true;
  const gapMs = Math.max(0, bulkEmailForm.gapSeconds) * 1000;
  const items = bulkEmailProgress.value;
  // Sequential: each account waits for its own code to arrive in Gmail
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    item.status = "working";
    try {
      const r = await accountsApi.autoLoginEmail(
        item.id,
        bulkEmailForm.gmail,
        bulkEmailForm.appPassword,
        bulkEmailForm.tag,
      );
      item.status = "done";
      item.message = r.email;
    } catch (e: any) {
      item.status = "failed";
      item.message =
        e?.response?.data?.error ??
        e?.message ??
        t("accounts.bulkEmail.errors.failed");
    }
    // Space out requests to avoid Telegram flood limits (skip after the last).
    if (i < items.length - 1 && gapMs > 0) await sleep(gapMs);
  }
  bulkEmailRunning.value = false;
  bulkEmailDoneAll.value = true;
  await load();
}

// Editing the credentials invalidates a prior successful test, forcing a re-test
// before Start becomes available again.
watch(
  () => [bulkEmailForm.gmail, bulkEmailForm.appPassword],
  () => {
    bulkEmailTestOk.value = null;
    bulkEmailTestMsg.value = "";
  },
);

// ── Bulk change credential state ──────────────────────────────────────────────
type BulkCredStatus = "pending" | "working" | "done" | "failed";
type BulkCredItem = {
  id: number;
  name: string;
  status: BulkCredStatus;
  message: string;
};

const showBulkCred = ref(false);
const bulkCredRunning = ref(false);
const bulkCredDoneAll = ref(false);
const bulkCredError = ref("");
const bulkCredTargets = ref<Account[]>([]);
const bulkCredProgress = ref<BulkCredItem[]>([]);
const bulkCredForm = reactive({
  currentPassword: "",
  newPassword: "",
  repeatPassword: "",
  removeDevices: false,
  removePasskeys: false,
  notesAppend: "",
  gapSeconds: 30,
});

const bulkCredDoneCount = computed(
  () =>
    bulkCredProgress.value.filter(
      (i) => i.status === "done" || i.status === "failed",
    ).length,
);

// 2FA / device / passkey changes need a live (authenticated) session.
function openBulkCred() {
  bulkCredTargets.value = accounts.value.filter(
    (a) => selectedIds.value.has(a.id) && a.authStatus === "authenticated",
  );
  bulkCredError.value = "";
  bulkCredRunning.value = false;
  bulkCredDoneAll.value = false;
  bulkCredProgress.value = [];
  bulkCredForm.currentPassword = "";
  bulkCredForm.newPassword = "";
  bulkCredForm.repeatPassword = "";
  bulkCredForm.removeDevices = false;
  bulkCredForm.removePasskeys = false;
  bulkCredForm.notesAppend = "";
  showBulkCred.value = true;
}

function closeBulkCred() {
  if (bulkCredRunning.value) return;
  showBulkCred.value = false;
}

async function startBulkCred() {
  if (bulkCredRunning.value) return;
  bulkCredError.value = "";
  if (!bulkCredForm.newPassword) {
    bulkCredError.value = t("accounts.bulkCred.errors.newPasswordRequired");
    return;
  }
  if (bulkCredForm.newPassword !== bulkCredForm.repeatPassword) {
    bulkCredError.value = t("accounts.bulkCred.errors.passwordMismatch");
    return;
  }
  if (!bulkCredTargets.value.length) return;

  const append = bulkCredForm.notesAppend.trim();
  bulkCredProgress.value = bulkCredTargets.value.map((a) => ({
    id: a.id,
    name: a.name,
    status: "pending",
    message: "",
  }));
  bulkCredRunning.value = true;
  const gapMs = Math.max(0, bulkCredForm.gapSeconds) * 1000;
  const items = bulkCredProgress.value;
  // Sequential to avoid Telegram flood limits
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    item.status = "working";
    try {
      await accountsApi.updateTwoFa(item.id, {
        currentPassword: bulkCredForm.currentPassword || undefined,
        newPassword: bulkCredForm.newPassword,
      });
      const hadPasskey = !!accounts.value.find((a) => a.id === item.id)
        ?.hasPasskey;
      const parts = [t("accounts.bulkCred.result.twoFaChanged")];
      if (bulkCredForm.removeDevices) {
        await accountsApi.terminateOtherSessions(item.id);
        parts.push(t("accounts.bulkCred.result.devicesRemoved"));
      }
      if (bulkCredForm.removePasskeys || hadPasskey) {
        // storedIds is server-pruned to passkeys that still exist on Telegram.
        const { passkeys, storedIds } = await accountsApi.getPasskeys(item.id);
        if (bulkCredForm.removePasskeys) {
          // Keep passkeys Bemby manages; remove all others.
          const toRemove = passkeys.filter((pk) => !storedIds.includes(pk.id));
          for (const pk of toRemove) {
            await accountsApi.deletePasskey(item.id, pk.id);
          }
          parts.push(
            t("accounts.bulkCred.result.passkeysRemoved").replace(
              "{n}",
              String(toRemove.length),
            ),
          );
        }
        // A 2FA password change drops passkeys on Telegram's side; re-add Bemby's
        // so it survives the credential change.
        if (hadPasskey && storedIds.length === 0) {
          await accountsApi.registerPasskey(item.id);
          parts.push(t("accounts.bulkCred.result.passkeyReadded"));
        }
      }
      if (append) {
        const acct = accounts.value.find((a) => a.id === item.id);
        const base = acct?.notes ? `${acct.notes}\n` : "";
        await accountsApi.update(item.id, { notes: base + append });
        parts.push(t("accounts.bulkCred.result.notesUpdated"));
      }
      item.status = "done";
      item.message = parts.join(", ");
    } catch (e: any) {
      item.status = "failed";
      item.message =
        e?.response?.data?.error ??
        e?.message ??
        t("accounts.bulkCred.errors.failed");
    }
    if (i < items.length - 1 && gapMs > 0) await sleep(gapMs);
  }
  bulkCredRunning.value = false;
  bulkCredDoneAll.value = true;
  await load();
}

// ── Bulk add passkey state ────────────────────────────────────────────────────
const showBulkPasskey = ref(false);
const bulkPasskeyRunning = ref(false);
const bulkPasskeyDoneAll = ref(false);
const bulkPasskeyTargets = ref<Account[]>([]);
const bulkPasskeyProgress = ref<BulkCredItem[]>([]);
const bulkPasskeyGapSeconds = ref(30);

const bulkPasskeyDoneCount = computed(
  () =>
    bulkPasskeyProgress.value.filter(
      (i) => i.status === "done" || i.status === "failed",
    ).length,
);

function openBulkPasskey() {
  bulkPasskeyTargets.value = accounts.value.filter(
    (a) => selectedIds.value.has(a.id) && a.authStatus === "authenticated",
  );
  bulkPasskeyRunning.value = false;
  bulkPasskeyDoneAll.value = false;
  bulkPasskeyProgress.value = [];
  showBulkPasskey.value = true;
}

function closeBulkPasskey() {
  if (bulkPasskeyRunning.value) return;
  showBulkPasskey.value = false;
}

async function startBulkPasskey() {
  if (bulkPasskeyRunning.value || !bulkPasskeyTargets.value.length) return;
  bulkPasskeyProgress.value = bulkPasskeyTargets.value.map((a) => ({
    id: a.id,
    name: a.name,
    status: "pending",
    message: "",
  }));
  bulkPasskeyRunning.value = true;
  const gapMs = Math.max(0, bulkPasskeyGapSeconds.value) * 1000;
  const items = bulkPasskeyProgress.value;
  // Sequential to avoid Telegram flood limits.
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    item.status = "working";
    try {
      const { storedIds } = await accountsApi.getPasskeys(item.id);
      if (storedIds.length) {
        // Already has a Bemby-managed passkey -- do not add another; verify it.
        const v = await accountsApi.verifyPasskey(item.id, storedIds[0]);
        if (v.ok) {
          item.status = "done";
          item.message = t("accounts.bulkPasskey.result.skippedValid");
        } else {
          item.status = "failed";
          item.message = t("accounts.bulkPasskey.result.existingInvalid");
        }
      } else {
        await accountsApi.registerPasskey(item.id);
        item.status = "done";
        item.message = t("accounts.bulkPasskey.result.added");
      }
    } catch (e: any) {
      item.status = "failed";
      item.message =
        e?.response?.data?.error ??
        e?.message ??
        t("accounts.bulkCred.errors.failed");
    }
    // Space out requests to avoid Telegram flood limits (skip after the last).
    if (i < items.length - 1 && gapMs > 0) await sleep(gapMs);
  }
  bulkPasskeyRunning.value = false;
  bulkPasskeyDoneAll.value = true;
  await load();
}

// ── Lifecycle ──────────────────────────────────────────────────────────────────
onMounted(async () => {
  await load();
  // Check enabled+authenticated accounts in the background; reload if any are now expired.
  try {
    const { expired } = await accountsApi.checkEnabledSessions();
    if (expired.length > 0) await load();
  } catch {
    // Background check failure is non-critical
  }
  // Auto-fetch TG name for authenticated accounts that have none stored yet.
  for (const a of accounts.value) {
    if (a.authStatus === "authenticated" && !a.tgDisplayName) {
      fetchMeta(a.id); // fire-and-forget, shows spinner in cell
    }
  }
  // Resume tracking a bulk-add batch still running from a previous page load.
  if (bulkMgmtEnabled.value) {
    try {
      const batch = await accountsApi.bulkAddStatus();
      if (batch?.running) {
        bulkBatch.value = batch;
        pollBulk();
      }
    } catch {
      // Non-critical
    }
    // Resume a bulk-rename batch still running from a previous page load.
    try {
      const batch = await accountsApi.bulkProfileStatus();
      if (batch?.running) {
        bulkTgRenameBatch.value = batch;
        pollBulkTgRename();
      }
    } catch {
      // Non-critical
    }
  }
});

async function load() {
  const params = () => ({
    page: page.value,
    pageSize: pageSize.value,
    search: searchText.value.trim() || undefined,
    sortKey: sortKey.value || undefined,
    sortDir: sortKey.value ? sortDir.value : undefined,
  });
  let [res, s] = await Promise.all([
    accountsApi.listPaged(params()),
    settingsApi.get(),
  ]);
  settings.value = s;
  if (!res.items.length && page.value > 1) {
    // Page emptied out (e.g. after deletes); step back once
    skipPageWatch = true;
    page.value -= 1;
    res = await accountsApi.listPaged(params());
  }
  accounts.value = res.items;
  total.value = res.total;
  // Drop selections no longer on the loaded page
  const visible = new Set(res.items.map((a) => a.id));
  selectedIds.value = new Set(
    [...selectedIds.value].filter((id) => visible.has(id)),
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function statusBadge(s: Account["authStatus"]) {
  const map: Record<string, string> = {
    authenticated: "badge badge-green",
    pending_code: "badge badge-orange",
    pending_2fa: "badge badge-orange",
    unauthenticated: "badge badge-grey",
    session_expired: "badge badge-red",
  };
  return map[s] ?? "badge badge-grey";
}

function fmtDate(iso: string) {
  const localeMap: Record<string, string> = { en: "en-AU", zh: "zh-CN" };
  return new Date(iso).toLocaleDateString(localeMap[locale.value] ?? "en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

// ── Add / Edit ─────────────────────────────────────────────────────────────────
function openAdd() {
  editTarget.value = null;
  Object.assign(form, {
    name: "",
    phoneNumber: "",
    apiId: "",
    apiHash: "",
    proxyId: "",
    appClientId: "",
    notes: "",
  });
  formError.value = "";
  showFormPhone.value = true;
  showForm.value = true;
}

function openEdit(a: Account) {
  editTarget.value = a;
  Object.assign(form, {
    name: a.name,
    phoneNumber: a.phoneNumber,
    apiId: String(a.apiId),
    apiHash: "",
    proxyId: a.proxyId ?? "",
    appClientId: a.appClientId ?? "",
    notes: a.notes ?? "",
  });
  formError.value = "";
  showFormPhone.value = false;
  showForm.value = true;
}

async function saveAccount() {
  formError.value = "";
  if (!form.name || !form.phoneNumber) {
    formError.value = t("accounts.errors.namePhoneRequired");
    return;
  }
  // On create, credentials are only optional when global defaults exist
  // (on edit, blank fields keep the account's stored credentials)
  if (
    !editTarget.value &&
    !hasGlobalTgCreds.value &&
    (!form.apiId || !form.apiHash)
  ) {
    formError.value = t("accounts.errors.apiCredsRequired");
    return;
  }
  saving.value = true;
  try {
    if (editTarget.value) {
      await accountsApi.update(editTarget.value.id, {
        name: form.name,
        phoneNumber: form.phoneNumber,
        apiId: Number(form.apiId),
        ...(form.apiHash ? { apiHash: form.apiHash } : {}),
        proxyId: form.proxyId || null,
        appClientId: form.appClientId || null,
        notes: form.notes || null,
      });
    } else {
      await accountsApi.create({
        name: form.name,
        phoneNumber: form.phoneNumber,
        apiId: Number(form.apiId),
        apiHash: form.apiHash,
        proxyId: form.proxyId || null,
        appClientId: form.appClientId || null,
        notes: form.notes || null,
      });
    }
    showForm.value = false;
    await load();
  } catch (err: any) {
    const raw = err.response?.data?.error as string | undefined;
    // Translate known backend messages; show others as-is
    formError.value = raw?.includes("apiId and apiHash are required")
      ? t("accounts.errors.apiCredsRequired")
      : raw?.includes("name and phoneNumber are required")
        ? t("accounts.errors.namePhoneRequired")
        : (raw ?? t("common.saveFailed"));
  } finally {
    saving.value = false;
  }
}

// ── Force Re-auth ─────────────────────────────────────────────────────────────
const forceReauthBusy = ref(false);

async function doForceReauth() {
  if (!editTarget.value) return;
  const msg =
    locale.value === "zh"
      ? "这将清除该账户的会话，您需要重新进行身份验证。确定吗？"
      : "This will clear the session for this account and require re-authentication. Continue?";
  if (!confirm(msg)) return;
  forceReauthBusy.value = true;
  try {
    await accountsApi.forceReauth(editTarget.value.id);
    showForm.value = false;
    await load();
  } catch (err: any) {
    formError.value = err.response?.data?.error ?? t("common.saveFailed");
  } finally {
    forceReauthBusy.value = false;
  }
}

async function remove(id: number) {
  if (!confirm(t("accounts.confirmDelete"))) return;
  await accountsApi.delete(id);
  await load();
}

async function toggleDisabled(a: Account) {
  await accountsApi.update(a.id, { disabled: !a.disabled });
  await load();
}

async function openCheckStatus(a: Account) {
  statusTarget.value = a;
  statusResult.value = null;
  statusError.value = "";
  statusChecking.value = true;
  showStatus.value = true;
  try {
    statusResult.value = await accountsApi.checkStatus(a.id);
  } catch (err: any) {
    statusError.value = err.response?.data?.error ?? "Failed to check status";
  } finally {
    statusChecking.value = false;
  }
  // Run spam check after checkStatus disconnects to avoid AUTH_KEY_DUPLICATED
  // (both calls create separate TelegramClient instances from the same session)
  if (!a.disabled) checkSpam(a);
}

// ── Auth flow ─────────────────────────────────────────────────────────────────
function openAuth(a: Account) {
  stopQrAuth();
  authTarget.value = a;
  authStep.value = "idle";
  authCode.value = "";
  authPassword.value = "";
  authError.value = "";
  authViaPasskey.value = false;
  showAuth.value = true;
  authBusy.value = false;
  resendBusy.value = false;
}

function closeAuth() {
  stopQrAuth();
  authPassword.value = "";
  showAuth.value = false;
}

onBeforeUnmount(closeAuth);

function stopQrAuth() {
  qrGeneration++;
  clearTimeout(qrPollTimer);
  qrLoading.value = false;
  qrUrl.value = "";
  authBusy.value = false;
  if (!qrAttempt) return;
  void accountsApi.cancelQrAuth(qrAttempt.accountId, qrAttempt.id).catch(() => undefined);
  qrAttempt = undefined;
}

async function startQrAuth() {
  if (!authTarget.value) return;
  stopQrAuth();
  const generation = qrGeneration;
  const accountId = authTarget.value.id;
  authStep.value = "qr";
  authError.value = "";
  authViaPasskey.value = false;
  qrLoading.value = true;
  try {
    const { id, url } = await accountsApi.startQrAuth(accountId);
    if (generation !== qrGeneration) {
      void accountsApi.cancelQrAuth(accountId, id).catch(() => undefined);
      return;
    }
    qrAttempt = { accountId, id };
    qrUrl.value = url;
    scheduleQrPoll();
  } catch (err: any) {
    if (generation === qrGeneration) {
      authError.value = err.response?.data?.error === "accountChanged"
        ? t("accounts.qrAuth.accountChanged") : t("accounts.qrAuth.qrUnavailable");
    }
  } finally {
    if (generation === qrGeneration) qrLoading.value = false;
  }
}

function scheduleQrPoll() {
  qrPollTimer = setTimeout(() => void advanceQrAuth(), 1500);
}

async function advanceQrAuth(password?: string) {
  const attempt = qrAttempt;
  if (!attempt) return;
  let step: QrAuthStep | "qrUnavailable";
  try {
    ({ step } = await accountsApi.advanceQrAuth(attempt.accountId, attempt.id, password));
  } catch {
    step = "qrUnavailable";
  }
  if (qrAttempt !== attempt) return;
  if (step === "waiting") {
    scheduleQrPoll();
  } else if (step === "2fa") {
    qrUrl.value = "";
    authStep.value = "2fa";
  } else if (step === "wrongPassword") {
    authError.value = t("accounts.twoFaWrongPassword");
  } else if (step === "done") {
    qrAttempt = undefined;
    closeAuth();
    await load();
  } else {
    stopQrAuth();
    authPassword.value = "";
    authStep.value = "qr";
    authError.value = t(`accounts.qrAuth.${step}`);
  }
}

// Translate known Telegram auth refusal codes into readable, localised messages.
function authErrorText(raw: string): string {
  if (!raw) return t("accounts.errors.verifyFailed");
  if (raw.includes("PASSWORD_HASH_INVALID"))
    return t("accounts.twoFaWrongPassword");
  if (raw.includes("PHONE_CODE_INVALID") || raw.includes("PHONE_CODE_EMPTY"))
    return t("accounts.errors.codeInvalid");
  if (raw.includes("PHONE_CODE_EXPIRED"))
    return t("accounts.errors.codeExpired");
  if (raw.startsWith("FLOOD")) return t("accounts.errors.flood");
  if (raw === "accountChanged") return t("accounts.qrAuth.accountChanged");
  return raw;
}

async function sendCode() {
  if (!authTarget.value) return;
  const generation = qrGeneration;
  const accountId = authTarget.value.id;
  authError.value = "";
  authBusy.value = true;
  try {
    const res = await accountsApi.requestCode(accountId);
    if (generation !== qrGeneration) return;
    if (res.method === "passkey") {
      authViaPasskey.value = true;
      if (res.step === "done") {
        showAuth.value = false;
        await load();
      } else {
        authStep.value = "2fa";
      }
    } else {
      authViaPasskey.value = false;
      isCodeViaApp.value = res.isCodeViaApp ?? false;
      authStep.value = "code";
    }
  } catch (err: any) {
    if (generation !== qrGeneration) return;
    authError.value = authErrorText(
      err.response?.data?.error ?? err.message ?? "",
    );
  } finally {
    if (generation === qrGeneration) authBusy.value = false;
  }
}

async function resendCode() {
  if (!authTarget.value) return;
  const generation = qrGeneration;
  const accountId = authTarget.value.id;
  resendBusy.value = true;
  try {
    const res = await accountsApi.resendCode(accountId);
    if (generation !== qrGeneration) return;
    isCodeViaApp.value = res.isCodeViaApp;
  } catch (err: any) {
    if (generation !== qrGeneration) return;
    authError.value =
      err.response?.data?.error ?? t("accounts.errors.sendFailed");
  } finally {
    if (generation === qrGeneration) resendBusy.value = false;
  }
}

async function verifyCode() {
  if (!authTarget.value) return;
  const generation = qrGeneration;
  const accountId = authTarget.value.id;
  authError.value = "";
  authBusy.value = true;
  try {
    const res = await accountsApi.verify(accountId, {
      code: authCode.value,
    });
    if (generation !== qrGeneration) return;
    if (res.step === "2fa") {
      authStep.value = "2fa";
    } else {
      showAuth.value = false;
      await load();
    }
  } catch (err: any) {
    if (generation !== qrGeneration) return;
    authError.value = authErrorText(
      err.response?.data?.error ?? err.message ?? "",
    );
  } finally {
    if (generation === qrGeneration) authBusy.value = false;
  }
}

async function verify2fa() {
  if (!authTarget.value || !authPassword.value) return;
  const generation = qrGeneration;
  const accountId = authTarget.value.id;
  authError.value = "";
  authBusy.value = true;
  try {
    if (qrAttempt) {
      await advanceQrAuth(authPassword.value);
      return;
    }
    await accountsApi.verify(accountId, {
      password: authPassword.value,
    });
    if (generation !== qrGeneration) return;
    showAuth.value = false;
    await load();
  } catch (err: any) {
    if (generation !== qrGeneration) return;
    authError.value = authErrorText(
      err.response?.data?.error ?? err.message ?? "",
    );
  } finally {
    if (generation === qrGeneration) authBusy.value = false;
  }
}
</script>

<style scoped>
.phone-mask-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.phone-eye-btn {
  border: none;
  background: transparent;
  color: #9ca3af;
  cursor: pointer;
  padding: 2px 4px;
  font-size: 12px;
  line-height: 1;
  border-radius: 4px;
}

.phone-eye-btn:hover {
  color: #374151;
  background: rgba(0, 0, 0, 0.05);
}

.phone-input-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
}

.phone-input-wrap .form-input {
  flex: 1;
}

.phone-input-toggle {
  flex-shrink: 0;
  color: #6b7280;
}

.auth-qr-code {
  display: flex;
  justify-content: center;
  margin-top: 16px;
}

.device-model-preview {
  margin-top: 3px;
  font-size: 11px;
  color: #888;
  font-family: var(--font-mono, monospace);
}

.phone-country {
  margin-top: 3px;
  font-size: 11px;
  color: #888;
  white-space: nowrap;
}

.phone-country-flag {
  margin-right: 3px;
  font-size: 13px;
}

.device-model-preview i {
  margin-right: 4px;
  opacity: 0.7;
}

.device-model-preview-form {
  margin-top: 6px;
  font-size: 12px;
  color: #888;
  display: flex;
  align-items: center;
  gap: 5px;
}

.device-model-preview-form .dmp-value {
  font-family: var(--font-mono, monospace);
  color: #555;
}

.tg-name-cell {
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 6px;
}

.tg-name-text {
  font-size: 13px;
}

.tg-name-username {
  font-size: 11px;
  color: #888;
}

.tg-name-loading {
  display: flex;
  align-items: center;
}

.tg-name-refresh {
  opacity: 0;
  transition: opacity 0.15s;
  padding: 2px 4px;
  font-size: 11px;
}

tr:hover .tg-name-refresh {
  opacity: 1;
}

@media (max-width: 767px) {
  .tg-name-cell {
    display: none;
  }
}

.btn-xs {
  padding: 2px 6px;
  font-size: 11px;
  height: 22px;
}

/* Minimal inline spinner */
.spinner-xs {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid #e5e7eb;
  border-top-color: #6366f1;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.page-header-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}

.code-hint-note {
  font-size: 12px;
  color: #9ca3af;
  margin: 6px 0 12px;
  line-height: 1.5;
}

.warn-box {
  background: #fff7ed;
  border: 1px solid #fed7aa;
  border-radius: 6px;
  padding: 10px 14px;
  font-size: 13px;
  color: #92400e;
  line-height: 1.5;
}

.edit-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  border-bottom: 2px solid #e5e7eb;
  margin-bottom: 16px;
}

.edit-tab {
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 500;
  color: #6b7280;
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -2px;
  cursor: pointer;
  transition:
    color 0.15s,
    border-color 0.15s;
}

.edit-tab:hover {
  color: #374151;
}

.edit-tab.active {
  color: #4f46e5;
  border-bottom-color: #4f46e5;
}

.btn-inline {
  width: auto;
  display: inline-flex;
}

.sessions-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.sessions-header .form-section-label {
  margin-bottom: 0;
}

.sessions-empty {
  font-size: 13px;
  color: #9ca3af;
  padding: 12px 0;
}

.sessions-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.session-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  background: #fafafa;
}

.session-current {
  background: #f0fdf4;
  border-color: #bbf7d0;
}

.session-info {
  flex: 1;
  min-width: 0;
}

.session-device {
  font-size: 13px;
  font-weight: 500;
  color: #111827;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}

.session-meta {
  font-size: 11px;
  color: #6b7280;
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.section-divider {
  border: none;
  border-top: 1px solid #e5e7eb;
  margin: 16px 0 12px;
}

.form-section-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #888;
  margin-bottom: 12px;
}

.form-hint {
  font-size: 11px;
  color: #9ca3af;
  margin: 0 0 4px;
}

.input-with-toggle {
  position: relative;
  display: flex;
  align-items: center;
}

.input-with-toggle .form-input {
  padding-right: 38px;
  flex: 1;
}

.toggle-secret-btn {
  position: absolute;
  right: 8px;
  background: none;
  border: none;
  cursor: pointer;
  color: #888;
  padding: 4px;
  line-height: 1;
}

.toggle-secret-btn:hover {
  color: #444;
}

.row-disabled td {
  opacity: 0.5;
}

tbody tr:nth-child(even):not(.row-selected) td {
  background: #f0f2f5;
}

.row-selected td {
  background: #bfdbfe;
}

.status-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 0;
  border-bottom: 1px solid #f0f0f0;
  font-size: 13px;
}

.status-label {
  min-width: 110px;
  font-weight: 500;
  color: #666;
  flex-shrink: 0;
}

.restriction-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 6px 0;
  border-bottom: 1px solid #f5f5f5;
}

th.sortable {
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}

.sort-ind {
  margin-left: 5px;
  font-size: 11px;
}

.sort-ind-dim {
  opacity: 0.3;
}

th.sortable:hover .sort-ind-dim {
  opacity: 0.6;
}

.drag-handle {
  cursor: grab;
  color: #ccc;
  padding: 0 4px;
  user-select: none;
  width: 20px;
}

.drag-handle:hover {
  color: #888;
}

tr[draggable] {
  cursor: default;
}

tr.drag-over td {
  background: #eef2ff;
}

.action-sheet-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  z-index: 200;
  display: flex;
  align-items: flex-end;
}

.action-sheet {
  background: #fff;
  border-radius: 16px 16px 0 0;
  width: 100%;
  padding-bottom: max(16px, env(safe-area-inset-bottom));
  box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.12);
}

.action-sheet-header {
  padding: 14px 20px 10px;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #888;
  border-bottom: 1px solid #f0f0f0;
}

.action-sheet-btn {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  padding: 15px 20px;
  background: none;
  border: none;
  font-size: 15px;
  color: #1a1a2e;
  cursor: pointer;
  text-align: left;
  transition: background 0.1s;
}

.action-sheet-btn:not(:disabled):active {
  background: #f5f5f5;
}

.action-sheet-btn.danger {
  color: #e63946;
}

.action-sheet-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.action-sheet-divider {
  height: 1px;
  background: #f0f0f0;
  margin: 4px 0;
}

/* ── Bulk add ── */
.modal-lg {
  width: 640px;
}

.bulk-add-hint {
  color: #666;
  font-size: 13px;
  margin-bottom: 12px;
}

.bulk-add-textarea {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
  white-space: pre;
  overflow-wrap: normal;
  overflow-x: auto;
}

.bulk-add-progress-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  font-size: 14px;
  font-weight: 600;
}

.bulk-add-running {
  color: #1296db;
  font-weight: 500;
}

.bulk-add-finished {
  color: #52c41a;
  font-weight: 500;
}

.bulk-add-list {
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  max-height: 50vh;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bulk-add-item {
  display: flex;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid #eee;
  border-radius: 8px;
}

.bulk-email-test {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: -4px 0 14px;
  flex-wrap: wrap;
}

.bulk-email-test .btn {
  margin-left: auto;
}

.bulk-email-test-ok {
  color: #52c41a;
  font-size: 13px;
}

.bulk-email-test-fail {
  color: #ff4d4f;
  font-size: 13px;
  word-break: break-word;
}

.bulk-email-preview {
  margin-top: 6px;
  font-size: 12px;
  color: #666;
}

.bulk-email-preview span {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #1296db;
  word-break: break-all;
}

.bulk-clean-accounts {
  margin-top: 12px;
  max-height: 180px;
  overflow-y: auto;
  border: 1px solid #eee;
  border-radius: 8px;
}

.bulk-clean-account {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 13px;
  border-bottom: 1px solid #f2f2f2;
}

.bulk-clean-account:last-child {
  border-bottom: none;
}

.bulk-tgrename-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.bulk-tgrename-arrow {
  color: #1296db;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bulk-tgrename-arrow i {
  margin-right: 4px;
  opacity: 0.6;
}

.bulk-add-options {
  margin-top: 16px;
  padding: 16px 18px;
  background: #f7f8fa;
  border: 1px solid #ececf0;
  border-radius: 10px;
}

.bulk-add-options .form-section-label {
  margin: 0 0 14px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #8a8a94;
}

.bulk-add-options .form-group {
  margin-bottom: 12px;
}

.bulk-add-options .form-hint {
  margin-top: 5px;
}

.bulk-add-options-row {
  display: flex;
  gap: 12px;
}

.bulk-add-options-row .form-group {
  flex: 1;
  min-width: 0;
}

/* Divider before the "how to parse" controls */
.bulk-add-options .form-check {
  margin: 16px 0 12px;
  padding-top: 14px;
  border-top: 1px dashed #e0e0e6;
  font-size: 13px;
  font-weight: 500;
  color: #444;
  cursor: pointer;
}

.bulk-add-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  background: #fbfbfd;
}

.bulk-add-multiselect {
  min-height: 92px;
  padding: 4px;
}

.bulk-add-cred-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}

.bulk-add-cred-row .form-input:first-child {
  flex: 0 0 130px;
}

.bulk-add-cred-row .form-input:nth-child(2) {
  flex: 1;
  min-width: 0;
}

.bulk-add-cred-actions {
  display: flex;
  gap: 8px;
  margin: 4px 0 8px;
}

.bulk-rename-preview {
  border: 1px solid #e0e0e6;
  border-radius: 6px;
  padding: 8px 10px;
  background: #fbfbfd;
  font-size: 13px;
}

.bulk-rename-preview-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
}

.bulk-rename-old {
  color: #888;
}

.bulk-rename-new {
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.bulk-add-status-dot {
  flex: 0 0 auto;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  margin-top: 5px;
  background: #d0d0d0;
}
.bulk-add-status-dot.status-done {
  background: #52c41a;
}
.bulk-add-status-dot.status-created {
  background: #1296db;
}
.bulk-add-status-dot.status-skipped {
  background: #95de64;
}
.bulk-add-status-dot.status-failed {
  background: #ff4d4f;
}
.bulk-add-status-dot.status-pending,
.bulk-add-status-dot.status-waiting {
  background: #d0d0d0;
}
.bulk-add-status-dot.status-requesting_code,
.bulk-add-status-dot.status-fetching_code,
.bulk-add-status-dot.status-submitting_code,
.bulk-add-status-dot.status-submitting_2fa,
.bulk-add-status-dot.status-cleaning,
.bulk-add-status-dot.status-fetching,
.bulk-add-status-dot.status-updating,
.bulk-add-status-dot.status-working {
  background: #1296db;
  animation: bulk-pulse 1s ease-in-out infinite;
}
.bulk-add-status-dot.status-retrying {
  background: #faad14;
  animation: bulk-pulse 1s ease-in-out infinite;
}

@keyframes bulk-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}

.bulk-add-item-body {
  flex: 1;
  min-width: 0;
}

.bulk-add-item-top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.bulk-add-phone {
  color: #666;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}

.bulk-menu {
  position: relative;
  display: inline-block;
}
.bulk-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
}
.bulk-menu-list {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 100;
  min-width: 220px;
  background: #fff;
  border: 1px solid #e5e5e5;
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
  padding: 6px;
}
.bulk-menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  background: none;
  border: none;
  border-radius: 6px;
  font-size: 14px;
  color: #1a1a2e;
  cursor: pointer;
  text-align: left;
}
.bulk-menu-item:not(:disabled):hover {
  background: #f5f5f7;
}
.bulk-menu-item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.bulk-menu-item.danger {
  color: #e63946;
}
.bulk-menu-item i {
  width: 16px;
  text-align: center;
}
.bulk-menu-divider {
  height: 1px;
  background: #f0f0f0;
  margin: 4px 0;
}

.bulk-add-item-status {
  margin-left: auto;
  font-size: 12px;
  color: #888;
}

.bulk-add-item-msg {
  font-size: 12px;
  color: #999;
  margin-top: 3px;
  word-break: break-word;
}

.bulk-add-item-error {
  color: #ff4d4f;
}
</style>
