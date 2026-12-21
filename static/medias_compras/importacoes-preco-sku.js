(function (global) {
    'use strict';

    function confirmar(resposta, pedido) {
        const salvo = resposta?.preco_sku;
        if (!resposta?.success || salvo?.sku !== pedido.sku || salvo.store_id !== pedido.store_id
            || salvo.valor_unitario_usd !== pedido.valor_unitario_usd || !Number.isFinite(salvo.total_usd)) {
            throw new Error('O servidor não confirmou o novo preço deste SKU.');
        }
        return salvo;
    }

    function editar({ campo, exibicao, sku, loja, valor, salvar, setErro, aoFechar }) {
        if (campo.querySelector('input') || campo.hasAttribute('aria-busy')) return;
        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'decimal';
        input.setAttribute('aria-label', 'Preço unitário em dólar');
        input.value = valor == null ? '' : String(valor);
        const arrastavel = campo.draggable;
        campo.draggable = false;
        exibicao.hidden = true;
        campo.append(input);

        function fechar() {
            input.onblur = null;
            input.remove();
            exibicao.hidden = false;
            campo.draggable = arrastavel;
            if (aoFechar) queueMicrotask(aoFechar);
        }

        async function enviar() {
            if (!input.isConnected) return;
            const texto = input.value.trim();
            const novo = Number(texto.replace(',', '.'));
            if (!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(texto) || !Number.isFinite(novo)) {
                setErro('Informe um preço em dólar válido, por exemplo 1,15.');
                if (document.activeElement === input) input.select();
                else fechar();
                return;
            }
            fechar();
            setErro('');
            if (novo === valor) return;
            campo.setAttribute('aria-busy', 'true');
            try {
                await salvar({ sku, store_id: loja, valor_anterior_usd: valor ?? 0, valor_unitario_usd: novo });
            } finally {
                campo.removeAttribute('aria-busy');
                if (aoFechar) aoFechar();
            }
        }

        input.onblur = enviar;
        input.onkeydown = evento => {
            evento.stopPropagation();
            if (evento.key === 'Enter') { evento.preventDefault(); void enviar(); }
            if (evento.key === 'Escape') { fechar(); setErro(''); (exibicao.tabIndex >= 0 ? exibicao : campo).focus(); }
        };
        input.focus();
        input.select();
    }

    global.JKImportacoesPrecoSku = { editar, confirmar };
})(window);
