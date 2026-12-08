import axios from 'axios';
import { LeadProvider } from './lead-provider.interface.js';
import { NormalizedLead, SearchFilter } from '../types/lead.js';
import { db } from '../database/db.js';
import { CnaeService } from '../services/cnae.service.js';
import { createHash, randomUUID } from 'crypto';

function calculateDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

export class GooglePlacesAdapter implements LeadProvider {
  private apiKey: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.GOOGLE_PLACES_API_KEY || '';
  }

  getProviderName(): string {
    return 'PRODUCTION (Google Places API)';
  }

  public setApiKey(key: string): void {
    this.apiKey = key.trim();
  }

  private getCache(hashKey: string): any | null {
    try {
      const row = db.prepare('SELECT dados_json FROM cache_enriquecimento WHERE hash_chave = ?').get(hashKey) as { dados_json: string } | undefined;
      return row ? JSON.parse(row.dados_json) : null;
    } catch {
      return null;
    }
  }

  private setCache(hashKey: string, data: any): void {
    try {
      db.prepare(`
        INSERT INTO cache_enriquecimento (hash_chave, tipo_provedor, dados_json, criado_em)
        VALUES (?, 'GOOGLE_PLACES', ?, datetime('now', 'localtime'))
        ON CONFLICT(hash_chave) DO UPDATE SET
          dados_json = excluded.dados_json,
          criado_em = datetime('now', 'localtime')
      `).run(hashKey, JSON.stringify(data));
    } catch (e) {
      console.error('Erro ao gravar cache Google Places:', e);
    }
  }

  /**
   * Busca empresas na Google Places API (com suporte nativo à Nova Places API v1 e Fallback Legacy)
   */
  async searchCompanies(filter: SearchFilter): Promise<NormalizedLead[]> {
    if (!this.apiKey) {
      throw new Error(
        'GOOGLE_PLACES_API_KEY não configurada. Cole sua chave no arquivo .env ou no modal de Configurações.'
      );
    }

    const hasGps = filter.latitude !== undefined && filter.longitude !== undefined;
    const cleanSector = filter.bairro && filter.bairro !== 'TODOS'
      ? filter.bairro.replace(/\s*\([^)]*\)/g, '').trim()
      : '';
    const sector = cleanSector;
    const cleanCity = filter.cidade.replace(/\s*\([^)]*\)/g, '').trim();

    // Suporta múltiplos CNAEs oficiais, CNAE único, razão social ou atividade livre
    const cnaeList = Array.isArray(filter.cnaes) && filter.cnaes.length > 0 ? filter.cnaes : [];
    const searchTasks: Array<{ queryTerm: string; cnaeCode: string; cnaeDesc: string }> = [];

    if (cnaeList.length > 0) {
      for (const c of cnaeList.slice(0, 4)) {
        const term = CnaeService.toSearchQueryTerm(c.descricao || c.codigo);
        const fullTerm = filter.razao_social ? `${filter.razao_social} ${term}` : term;
        searchTasks.push({
          queryTerm: fullTerm.trim(),
          cnaeCode: c.codigo || filter.cnae || '4711-3/01',
          cnaeDesc: c.descricao || term,
        });
      }
    } else {
      const rawActivity = filter.termo_atividade || filter.atividade || filter.cnae || 'comércio';
      const cleanedActivity = CnaeService.toSearchQueryTerm(rawActivity);
      const fullTerm = filter.razao_social ? `${filter.razao_social} ${cleanedActivity}` : cleanedActivity;
      searchTasks.push({
        queryTerm: fullTerm.trim(),
        cnaeCode: filter.cnae || '4711-3/01',
        cnaeDesc: filter.termo_atividade || filter.atividade || 'Comércio Físico Local',
      });
    }

    const cepPart = filter.cep ? filter.cep.replace(/\D/g, '') : '';
    const requestedMax = filter.somente_celular || filter.somente_com_telefone ? 20 : (filter.limite && filter.limite <= 20 ? filter.limite : 20);

    const primaryQuery = hasGps && cleanCity === 'Localização Atual'
      ? searchTasks[0].queryTerm
      : `${searchTasks[0].queryTerm} ${cleanSector} ${cepPart} ${cleanCity} ${filter.uf}`.replace(/\s+/g, ' ').trim();

    const hash = createHash('md5')
      .update(`gplaces_v2:${JSON.stringify(searchTasks)}:${cleanSector}:${cepPart}:${cleanCity}:${filter.uf}:${filter.latitude || 0}:${filter.longitude || 0}:${filter.raio_km || 3}:${requestedMax}`)
      .digest('hex');
    const cached = this.getCache(hash);
    if (cached) return cached;

    // 1. Tentativa com a Nova Google Places API (Places API New - recomendada e ativada pelo usuário)
    try {
      const newApiUrl = 'https://places.googleapis.com/v1/places:searchText';
      const leads: NormalizedLead[] = [];
      const seenPlaceIds = new Set<string>();

      for (const task of searchTasks) {
        const query = hasGps && cleanCity === 'Localização Atual'
          ? task.queryTerm
          : `${task.queryTerm} ${cleanSector} ${cepPart} ${cleanCity} ${filter.uf}`.replace(/\s+/g, ' ').trim();

        console.log(`[GooglePlacesAdapter] Consultando Places API (New) para: "${query}" (GPS: ${hasGps ? `${filter.latitude}, ${filter.longitude} raio ${filter.raio_km || 3}km` : 'Não'})`);

        const requestPayload: any = {
          textQuery: query,
          languageCode: 'pt-BR',
          maxResultCount: requestedMax,
        };

        if (hasGps) {
          requestPayload.locationBias = {
            circle: {
              center: {
                latitude: filter.latitude,
                longitude: filter.longitude,
              },
              radius: (filter.raio_km || 3) * 1000.0,
            },
          };
        }

        const response = await axios.post(
          newApiUrl,
          requestPayload,
          {
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': this.apiKey,
              'X-Goog-FieldMask':
                'places.id,places.displayName,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri',
            },
            timeout: 12000,
          }
        );

        const places = response.data?.places || [];

        for (const place of places) {
          if (!place.id || seenPlaceIds.has(place.id)) continue;
          seenPlaceIds.add(place.id);

          const name = place.displayName?.text || 'Comércio Local';
          const phone = place.nationalPhoneNumber || place.internationalPhoneNumber;
          let whatsappNum: string | undefined = undefined;

          if (phone) {
            const digits = phone.replace(/\D/g, '');
            if (digits.length >= 10) {
              whatsappNum = digits.startsWith('55') ? digits : `55${digits}`;
            }
          }

          // Tenta extrair número, logradouro e bairro do endereço formatado
          const addressParts = (place.formattedAddress || '').split(',');
          const street = addressParts[0] || 'Avenida Comercial';
          const numPart = addressParts[1] ? addressParts[1].trim().split(' ')[0] : 'S/N';

          let distanciaMetros: number | undefined = undefined;
          let distanciaFormatada: string | undefined = undefined;

          if (hasGps && place.location?.latitude && place.location?.longitude) {
            distanciaMetros = calculateDistanceMeters(
              filter.latitude!,
              filter.longitude!,
              place.location.latitude,
              place.location.longitude
            );
            distanciaFormatada = distanciaMetros < 1000 ? `${distanciaMetros}m` : `${(distanciaMetros / 1000).toFixed(1)}km`;
          }

          const lead: NormalizedLead = {
            id: randomUUID(),
            cnpj: `GPLACES-${place.id.substring(0, 10)}`,
            razao_social: name,
            nome_fantasia: name,
            cnae_principal: task.cnaeCode,
            cnae_descricao: task.cnaeDesc,
            situacao_cadastral: 'ATIVA',
            porte: 'ME',
            logradouro: street,
            numero: numPart,
            bairro: sector || 'Setor Comercial',
            municipio: filter.cidade,
            uf: filter.uf.toUpperCase(),
            cep: cepPart || '74000-000',
            telefone_comercial: phone,
            telefone_whatsapp: whatsappNum,
            whatsapp_url: whatsappNum ? `https://wa.me/${whatsappNum}` : undefined,
            site_url: place.websiteUri,
            google_place_id: place.id,
            rating: place.rating || 0,
            total_reviews: place.userRatingCount || 0,
            latitude: place.location?.latitude,
            longitude: place.location?.longitude,
            distancia_metros: distanciaMetros,
            distancia_formatada: distanciaFormatada,
            status: 'NOVO_LEAD',
            anotacoes: distanciaFormatada
              ? `📍 A ${distanciaFormatada} de você (${place.formattedAddress || ''})`
              : `Localizado em tempo real no Google Maps (${place.formattedAddress || ''}).`,
            tags: distanciaFormatada
              ? `Ao Meu Redor (${distanciaFormatada}), Google Maps Real`
              : `CNAE ${task.cnaeCode}, Google Maps Real`,
            origem_fonte: 'GOOGLE_PLACES',
            criado_em: new Date().toISOString(),
          };

          leads.push(lead);
        }
      }

      if (hasGps) {
        leads.sort((a, b) => (a.distancia_metros || 999999) - (b.distancia_metros || 999999));
      }

      if (leads.length > 0) {
        this.setCache(hash, leads);
        return leads;
      }
    } catch (newApiErr: any) {
      console.warn('[GooglePlacesAdapter] Places API (New) retorno:', newApiErr?.response?.data || newApiErr.message);
    }

    const query = primaryQuery;

    // 2. Fallback para Google Places Text Search Legacy
    try {
      console.log(`[GooglePlacesAdapter] Tentando Fallback Legacy para: "${query}"`);
      const legacyUrl = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(query)}&key=${this.apiKey}&language=pt-BR`;
      const legacyRes = await axios.get(legacyUrl, { timeout: 10000 });

      if (legacyRes.data.status === 'OK') {
        const results = legacyRes.data.results || [];
        const leads: NormalizedLead[] = [];

        for (const place of results.slice(0, 15)) {
          const lead: NormalizedLead = {
            id: randomUUID(),
            cnpj: `GPLACES-${place.place_id.substring(0, 10)}`,
            razao_social: place.name,
            nome_fantasia: place.name,
            cnae_principal: filter.cnae || '4711-3/01',
            cnae_descricao: 'Comércio Local (Google Maps)',
            situacao_cadastral: 'ATIVA',
            porte: 'ME',
            logradouro: place.formatted_address || '',
            numero: 'S/N',
            bairro: sector || 'Setor Comercial',
            municipio: filter.cidade,
            uf: filter.uf.toUpperCase(),
            cep: '74000-000',
            google_place_id: place.place_id,
            rating: place.rating || 0,
            total_reviews: place.user_ratings_total || 0,
            latitude: place.geometry?.location?.lat,
            longitude: place.geometry?.location?.lng,
            status: 'NOVO_LEAD',
            origem_fonte: 'GOOGLE_PLACES',
            criado_em: new Date().toISOString(),
          };
          leads.push(lead);
        }

        if (leads.length > 0) {
          this.setCache(hash, leads);
          return leads;
        }
      }
    } catch (legacyErr: any) {
      console.error('[GooglePlacesAdapter] Erro no fallback legacy:', legacyErr.message);
    }

    return [];
  }

  async enrichLead(lead: NormalizedLead): Promise<NormalizedLead> {
    if (lead.telefone_comercial && lead.site_url) {
      return lead;
    }

    if (!this.apiKey || !lead.google_place_id) {
      return lead;
    }

    try {
      const detailsUrl = `https://places.googleapis.com/v1/places/${lead.google_place_id}`;
      const res = await axios.get(detailsUrl, {
        headers: {
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': 'nationalPhoneNumber,internationalPhoneNumber,websiteUri,rating,userRatingCount',
        },
        timeout: 8000,
      });

      const data = res.data;
      const phone = data.nationalPhoneNumber || data.internationalPhoneNumber;
      let whatsapp: string | undefined = undefined;

      if (phone) {
        const clean = phone.replace(/\D/g, '');
        if (clean.length >= 10) {
          whatsapp = clean.startsWith('55') ? clean : `55${clean}`;
        }
      }

      return {
        ...lead,
        telefone_comercial: phone || lead.telefone_comercial,
        telefone_whatsapp: whatsapp || lead.telefone_whatsapp,
        whatsapp_url: whatsapp ? `https://wa.me/${whatsapp}` : lead.whatsapp_url,
        site_url: data.websiteUri || lead.site_url,
        rating: data.rating || lead.rating,
        total_reviews: data.userRatingCount || lead.total_reviews,
        atualizado_em: new Date().toISOString(),
      };
    } catch {
      return lead;
    }
  }
}
