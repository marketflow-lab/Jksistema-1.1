function removerChaveMapaLocal(storageKey, listaId) {
    const id = String(listaId || '').trim();
    if (!id || !storageKey) return;
    try {
        const mapa = JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
        if (Object.prototype.hasOwnProperty.call(mapa, id)) {
            delete mapa[id];
            localStorage.setItem(storageKey, JSON.stringify(mapa));
        }
    } catch (_e) {}
}

function limparReferenciasListaExcluida(listaId) {
    const id = String(listaId || '').trim();
    if (!id) return;

    removerChaveMapaLocal('jk_lista_status_cancelado_override', id);
    removerChaveMapaLocal('importacoes_lista_resumo_editavel', id);

    try {
        const embarques = JSON.parse(localStorage.getItem('jk_embarques_importacoes') || '[]');
        const origem = Array.isArray(embarques) ? embarques : [];
        let alterou = false;
        const atualizados = origem.map((emb) => {
            const idsAntes = Array.isArray(emb.lista_ids) ? emb.lista_ids.map(String) : [];
            const idsDepois = idsAntes.filter((listaIdItem) => String(listaIdItem) !== id);
            if (idsDepois.length !== idsAntes.length) {
                alterou = true;
                return { ...emb, lista_ids: idsDepois, updated_at: new Date().toISOString() };
            }
            return emb;
        }).filter((emb) => Array.isArray(emb.lista_ids) && emb.lista_ids.length > 0);

        if (alterou || atualizados.length !== origem.length) {
            localStorage.setItem('jk_embarques_importacoes', JSON.stringify(atualizados));
        }
    } catch (_e) {}
}
