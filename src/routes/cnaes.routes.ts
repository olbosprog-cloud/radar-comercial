import { FastifyInstance } from 'fastify';
import { CnaeService } from '../services/cnae.service.js';
import { CnpjEnrichmentService } from '../services/cnpj-enrichment.service.js';
import { LeadService } from '../services/lead.service.js';

export async function cnaesRoutes(app: FastifyInstance) {
  /**
   * Lista todas as 21 Seções Econômicas oficiais do IBGE para popular o dropdown de CNAEs
   * GET /api/cnaes/sections
   */
  app.get('/api/cnaes/sections', async () => {
    const sections = await CnaeService.getSections();
    return {
      success: true,
      total: sections.length,
      sections,
    };
  });

  /**
   * Autocomplete e listagem oficial de TODOS os 1.332 CNAEs do Brasil (IBGE)
   * GET /api/cnaes?q=4722&secao=G&limit=500
   */
  app.get<{
    Querystring: { q?: string; secao?: string; limit?: string };
  }>('/api/cnaes', async (req) => {
    const q = req.query.q || '';
    const secao = req.query.secao || undefined;
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 1400) : 25;
    const cnaes = await CnaeService.searchCnaes(q, limit, secao);
    return {
      success: true,
      total: cnaes.length,
      cnaes,
    };
  });

  /**
   * Consulta um CNPJ avulso na Receita (OpenCNPJa / BrasilAPI) trazendo Sócios/Proprietário (QSA),
   * telefones, e-mail, capital social e opcionalmente salva como lead no CRM.
   */
  app.post<{
    Body: { cnpj: string; save_as_lead?: boolean };
  }>('/api/cnpj/lookup', async (req, reply) => {
    const { cnpj, save_as_lead = false } = req.body || {};
    if (!cnpj) {
      return reply.status(400).send({ success: false, error: 'Informe o CNPJ para consultar.' });
    }

    try {
      const data = await CnpjEnrichmentService.lookupCnpj(cnpj);
      let savedLead = null;

      if (save_as_lead) {
        savedLead = CnpjEnrichmentService.toNormalizedLead(data);
        LeadService.saveLead(savedLead);
      }

      return {
        success: true,
        data,
        saved_lead: savedLead,
      };
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        error: err?.message || 'Erro ao consultar CNPJ.',
      });
    }
  });

  /**
   * Enriquece um lead existente com o CNPJ informado, buscando Nome do Proprietário / Sócios (QSA),
   * telefone da Receita, e-mail, capital social e porte.
   */
  app.post<{
    Params: { id: string };
    Body: { cnpj?: string };
  }>('/api/leads/:id/enrich-cnpj', async (req, reply) => {
    const { id } = req.params;
    const lead = LeadService.getLeadById(id);
    if (!lead) {
      return reply.status(404).send({ success: false, error: 'Lead não encontrado.' });
    }

    const rawCnpj = req.body?.cnpj || lead.cnpj;
    const cleanDigits = (rawCnpj || '').replace(/\D/g, '');
    if (cleanDigits.length !== 14) {
      return reply.status(400).send({
        success: false,
        error: 'Este estabelecimento ainda não possui um CNPJ de 14 dígitos vinculado. Informe o CNPJ para consultar o proprietário na Receita Federal.',
      });
    }

    try {
      const info = await CnpjEnrichmentService.lookupCnpj(cleanDigits);

      LeadService.updateLead(id, {
        cnpj: info.cnpj_formatado,
        socios_proprietario: info.socios_proprietario,
        email: info.email || lead.email,
        telefone_comercial: lead.telefone_comercial || info.telefone_comercial,
        capital_social: info.capital_social,
        natureza_juridica: info.natureza_juridica,
        porte: info.porte,
        data_abertura: info.data_abertura,
      });

      const updatedLead = LeadService.getLeadById(id);
      return {
        success: true,
        message: 'Dados do proprietário e Receita Federal atualizados!',
        owner_info: info,
        lead: updatedLead,
      };
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        error: err?.message || 'Falha ao consultar proprietário pelo CNPJ.',
      });
    }
  });

  /**
   * Enriquecimento em lote: busca automaticamente CNPJ Real (Receita Federal) e Sócios
   * para os leads selecionados (ou todos os leads atuais sem CNPJ/Sócio)
   */
  app.post<{
    Body: { lead_ids?: string[] };
  }>('/api/leads/enrich-cnpjs-batch', async (req) => {
    const { lead_ids = [] } = req.body || {};

    const all = LeadService.listLeads({ limit: 100 }).leads;
    const targets =
      lead_ids && lead_ids.length > 0
        ? all.filter((l) => lead_ids.includes(l.id))
        : all.slice(0, 20);

    if (targets.length === 0) {
      return {
        success: false,
        error: 'Nenhum estabelecimento na lista para buscar CNPJs.',
      };
    }

    const stats = await CnpjEnrichmentService.enrichLeadsBatchWithRealCnpjs(targets, { maxQsaLookups: 8 });

    // Atualiza os leads enriquecidos no SQLite (usando updateLead pelo id para atualizar o CNPJ antigo GPLACES-...)
    let updatedCount = 0;
    for (const lead of targets) {
      const hasRealCnpj = lead.cnpj && !lead.cnpj.startsWith('GPLACES-') && !lead.cnpj.startsWith('OSM-');
      if (hasRealCnpj || lead.socios_proprietario) {
        try {
          LeadService.updateLead(lead.id, {
            cnpj: lead.cnpj,
            socios_proprietario: lead.socios_proprietario,
            email: lead.email,
            capital_social: lead.capital_social,
            natureza_juridica: lead.natureza_juridica,
            porte: lead.porte,
            data_abertura: lead.data_abertura,
          });
          updatedCount++;
        } catch {
          // Caso o mesmo CNPJ já exista em outro registro, preserva sem erro
        }
      }
    }

    return {
      success: true,
      message: `${stats.cnpjsEncontrados} CNPJ(s) real(is) e ${stats.sociosEncontrados} sócio(s) encontrados na Receita Federal!`,
      cnpjs_encontrados: stats.cnpjsEncontrados,
      socios_encontrados: stats.sociosEncontrados,
      total_atualizados: updatedCount,
    };
  });
}
