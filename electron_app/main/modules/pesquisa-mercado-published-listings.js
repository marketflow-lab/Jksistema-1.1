'use strict';

// Public listing paths observed on Mercado Livre. The taxonomy path selects a
// candidate; only a fresh listing document can confirm its ID and supply offers.
const listingPaths = new Map([
    ['MLB1384', '/bebes/'],
    ['MLB1384/MLB40563', '/bebes/cercadinho/'],
    ['MLB1196', '/livros-revistas-comics/'],
    ['MLB1196/MLB437616', '/livros-revistas-comics/livros-fisicos/'],
    ['MLB1574', '/casa-moveis-decoracao/'],
    ['MLB271599/MLB442351', '/agro/pecas-maquinaria-agricola/'],
    // The refrigeration parts index publishes its children, and leaf landings can open on Trends.
    ['MLB5726/MLB1576/MLB438215', '/eletrodomesticos/refrigeracao/pecas-acessorios/'],
    ['MLB5726/MLB1576/MLB438215/MLB271848', '/eletrodomesticos/refrigeracao/pecas-acessorios/borrachas/'],
    ['MLB5726/MLB1576/MLB438215/MLB455782', '/eletrodomesticos/refrigeracao/pecas-acessorios/capas-freezers/'],
    ['MLB5726/MLB1576/MLB438215/MLB271907', '/eletrodomesticos/refrigeracao/pecas-acessorios/dobradicas/'],
    ['MLB5672', '/acessorios-veiculos/'],
    ['MLB5672/MLB438364/MLB412365/MLB456396', '/acessorios-caminhoes-interior-aquecedores/'],
    ['MLB1368', '/arte-papelaria-armarinho/'],
    ['MLB1276/MLB1293/MLB455558/MLB417840', '/esportes-fitness/patin-skateboard/pecas/freios-patins/'],
    ['MLB1276/MLB1362/MLB438947/MLB412088', '/esportes-fitness/camping-caca-pesca/artigos-caca/pecas/*_NoIndex_True']
]);

function publishedCategoryListing(pathIds) {
    if (!Array.isArray(pathIds) || !pathIds.every(id => typeof id === 'string' && /^MLB\d+$/.test(id))) return null;
    const pathname = listingPaths.get(pathIds.join('/'));
    return pathname ? 'https://lista.mercadolivre.com.br' + pathname : null;
}

module.exports = { publishedCategoryListing };
