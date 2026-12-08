import { FastifyInstance } from 'fastify';
import { CnaeService } from '../services/cnae.service.js';
import { CnpjEnrichmentService } from '../services/cnpj-enrichment.service.js';
import { LeadService } from '../services/lead.service.js';

export async function cnaesRoutes(app: FastifyInstance) {
  /**
   * Autocomplete oficial de TODOS os 1.332 CNAEs do Brasil (IBGE)
   * GET /api/cnaes?q=4722&limit=25  ou  GET /api/cnaes?q=acougue
   */
  app.get<{
    Querystring: { q?: string; limit?: string };
  }>('/api/cnaes', async (req) => {
    const q = req.query.q || '';
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 50) : 25;
    const cnaes = await CnaeService.searchCnaes(q, limit);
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
}
