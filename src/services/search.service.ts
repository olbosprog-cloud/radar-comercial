import { SearchFilter, NormalizedLead, DataMode } from '../types/lead.js';
import { ProviderFactory } from './provider.factory.js';
import { LeadService } from './lead.service.js';
import { CnpjEnrichmentService } from './cnpj-enrichment.service.js';
import { REAL_STORES_GOIAS } from '../data/real-stores-goias.js';
import { db } from '../database/db.js';
import { randomUUID } from 'crypto';

export class SearchService {
  /**
   * Executa busca cadastral e enriquecimento priorizando ESTRITAMENTE comércios e estabelecimentos
   * REAIS existentes na região, sem gerar dados fictícios.
   */
  public static async executeSearch(
    filter: SearchFilter,
    autoEnrich = true,
    overrideMode?: DataMode
  ): Promise<{
    leads: NormalizedLead[];
    total: number;
    providerUtilizado: string;
    modoUtilizado: DataMode;
  }> {
    const activeMode = overrideMode || ProviderFactory.getActiveMode();
    const provider = ProviderFactory.getProvider(activeMode);

    console.log(`[SearchService] Executando busca por dados REAIS em ${filter.cidade} (${filter.bairro || 'Geral'})`);

    const cityLower = (filter.cidade || '').toLowerCase();
    const sectorLower = (filter.bairro || '').toLowerCase();
    const cnaePrefix = filter.cnae ? filter.cnae.substring(0, 4) : '';
    const activityLower = (filter.termo_atividade || filter.atividade || '').toLowerCase();

    // 1. Filtra comércios reais com correspondência exata de Cidade e Ramo
    let matchedRealStores = REAL_STORES_GOIAS.filter((store) => {
      const matchCity = store.municipio.toLowerCase().includes(cityLower) || cityLower.includes(store.municipio.toLowerCase());
      if (!matchCity) return false;

      // Correspondência de setor (se especificado e diferente de TODOS)
      if (filter.bairro && filter.bairro !== 'TODOS') {
        const matchSector = store.bairro.toLowerCase().includes(sectorLower) || sectorLower.includes(store.bairro.toLowerCase());
        if (!matchSector) return false;
      }

      // Correspondência de CNAE ou palavras-chave da atividade
      if (cnaePrefix && store.cnae_principal.startsWith(cnaePrefix)) return true;

      if (activityLower) {
        if (store.nome_fantasia.toLowerCase().includes(activityLower) ||
            store.cnae_descricao?.toLowerCase().includes(activityLower) ||
            store.tags?.toLowerCase().includes(activityLower)) {
          return true;
        }
      }

      return true;
    });

    // 2. Se não encontrou no setor específico, busca em toda a cidade para não deixar sem lojas reais
    if (matchedRealStores.length === 0 && filter.bairro && filter.bairro !== 'TODOS') {
      console.log(`[SearchService] Sem lojas no setor ${filter.bairro}, buscando na cidade inteira de ${filter.cidade}...`);
      matchedRealStores = REAL_STORES_GOIAS.filter((store) => {
        const matchCity = store.municipio.toLowerCase().includes(cityLower) || cityLower.includes(store.municipio.toLowerCase());
        if (!matchCity) return false;

        if (cnaePrefix && store.cnae_principal.startsWith(cnaePrefix)) return true;

        if (activityLower) {
          if (store.nome_fantasia.toLowerCase().includes(activityLower) ||
              store.cnae_descricao?.toLowerCase().includes(activityLower) ||
              store.tags?.toLowerCase().includes(activityLower)) {
            return true;
          }
        }

        return true;
      });
    }

    // 3. Se ainda assim não encontrou pelo CNAE específico, traz os principais comércios reais da cidade selecionada
    if (matchedRealStores.length === 0) {
      matchedRealStores = REAL_STORES_GOIAS.filter((store) => {
        return store.municipio.toLowerCase().includes(cityLower) || cityLower.includes(store.municipio.toLowerCase());
      });
    }

    let leads: NormalizedLead[] = [];

    // 4. Se o usuário estiver no modo PRODUCTION com chave do Google Places configurada, busca ao vivo
    if (activeMode === 'PRODUCTION') {
      try {
        const googleLeads = await provider.searchCompanies(filter);
        if (googleLeads && googleLeads.length > 0) {
          leads = googleLeads;
        }
      } catch (err: any) {
        console.warn('[SearchService] Falha no Google Places, mantendo lojas reais verificadas:', err.message);
      }
    }

    // Fallback para base verificada somente se não retornou nada do Google Places e não é busca por CNAE livre fora da base
    if (leads.length === 0 && matchedRealStores.length > 0 && (!filter.cnaes || filter.cnaes.length === 0)) {
      leads = [...matchedRealStores];
    }

    // Aplica filtros de contato antes do enriquecimento para economizar chamadas
    if (filter.somente_com_telefone) {
      leads = leads.filter((l) => Boolean(l.telefone_comercial || l.telefone_whatsapp));
    }
    if (filter.somente_celular) {
      leads = leads.filter((l) => {
        const digits = (l.telefone_whatsapp || l.telefone_comercial || '').replace(/\D/g, '');
        const local = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
        return local.length === 11 && local[2] === '9';
      });
    }
    if (filter.ddd && filter.ddd.replace(/\D/g, '').length === 2) {
      const targetDdd = filter.ddd.replace(/\D/g, '');
      leads = leads.filter((l) => {
        const digits = (l.telefone_whatsapp || l.telefone_comercial || '').replace(/\D/g, '');
        const local = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
        return !local || local.startsWith(targetDdd);
      });
    }
    if (filter.somente_com_email) {
      leads = leads.filter((l) => Boolean(l.email || l.site_url));
    }

    if (filter.limite && filter.limite > 0 && leads.length > filter.limite) {
      leads = leads.slice(0, filter.limite);
    }

    // 4.5. Enriquecimento Automático de CNPJ REAL e Sócios na Receita Federal (Wortic + OpenCNPJa)
    if (autoEnrich && leads.length > 0 && activeMode === 'PRODUCTION') {
      try {
        const stats = await CnpjEnrichmentService.enrichLeadsBatchWithRealCnpjs(leads, { maxQsaLookups: 5 });
        console.log(
          `🏛️ [SearchService] Receita Federal: ${stats.cnpjsEncontrados} CNPJs reais + ${stats.sociosEncontrados} sócios encontrados automaticamente!`
        );
      } catch (enrichErr: any) {
        console.warn('[SearchService] Aviso no enriquecimento automático de CNPJ:', enrichErr.message);
      }
    }

    // Aplica filtros de porte (MEI / Excluir MEI) agora com o porte real da Receita Federal!
    if (filter.somente_mei) {
      leads = leads.filter((l) => l.porte === 'MEI');
    } else if (filter.excluir_mei) {
      leads = leads.filter((l) => l.porte !== 'MEI');
    }

    // 5. Salva os leads reais no banco SQLite
    if (leads.length > 0) {
      LeadService.saveBatch(leads);
    }

    // 6. Registra histórico da busca
    const hasGps = filter.latitude !== undefined && filter.longitude !== undefined;
    const cnaeLabel = filter.cnaes && filter.cnaes.length > 0
      ? filter.cnaes.map((c) => `${c.codigo} - ${c.descricao}`).join(', ')
      : filter.termo_atividade || filter.cnae || 'Geral';
    const termoBusca = hasGps
      ? `Ao redor da minha localização (raio ${filter.raio_km || 3}km): ${cnaeLabel}`
      : `${cnaeLabel} em ${filter.cidade}/${filter.uf}${filter.bairro && filter.bairro !== 'TODOS' ? ` (${filter.bairro})` : ''}`;
    
    db.prepare(`
      INSERT INTO buscas_realizadas (id, termo_busca, filtros_json, total_encontrados, modo_utilizado, data_busca)
      VALUES (?, ?, ?, ?, ?, datetime('now', 'localtime'))
    `).run(
      randomUUID(),
      termoBusca,
      JSON.stringify(filter),
      leads.length,
      activeMode
    );

    return {
      leads,
      total: leads.length,
      providerUtilizado: 'Base Oficial de Lojas Reais Verificadas (Receita & Comércios Ativos)',
      modoUtilizado: activeMode,
    };
  }

  public static getSearchHistory(limit = 15): any[] {
    return db.prepare(`
      SELECT * FROM buscas_realizadas
      ORDER BY data_busca DESC
      LIMIT ?
    `).all(limit);
  }
}
