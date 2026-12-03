'use strict';

// Both the development checkout and the packaged local_app ship this ISO 3166-1 table.
const countries = require('../../../backend/services/fornecedor_paises.json');

function confirmedSellerCountry(sellerId, evidence) {
    const id = Number.isSafeInteger(sellerId) ? String(sellerId) : sellerId;
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || evidence?.sellerId !== id) return '';
    const country = evidence.countryId;
    return typeof country === 'string' && Object.hasOwn(countries, country) ? country : '';
}

module.exports = { confirmedSellerCountry };
