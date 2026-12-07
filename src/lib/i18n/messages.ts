import type { Locale } from './locale';

export const MESSAGES = {
	en: {
		languageLabel: 'Language',
		english: 'English',
		portuguese: 'Português (Brasil)',
		apply: 'Apply',
		app: 'App',
		dashboard: 'Dashboard',
		commentFinder: 'Comment finder',
		usage: 'Usage',
		team: 'Team',
		help: 'Help',
		switchTeam: 'Switch team',
		signOut: 'Sign out',
		maintenance: 'Maintenance',
		moderationPaused: 'Moderation is paused.',
		databaseUnavailable: 'Moderaty is temporarily unable to reach its database — moderation is paused and your settings are safe. The page will work again automatically; nothing is required of you.',
		signInTitle: 'Sign in to Moderaty',
		signInDescription: 'Sign in with your Google account, then connect your YouTube channels to start moderating comments automatically.',
		signInGoogle: 'Sign in with Google',
		signInScope: 'Signing in only confirms who you are; it gives Moderaty no access to your YouTube channel. Connecting a channel is a separate step, with its own Google permission screen.',
		signInPreview: 'Once a channel is connected, a free preview shows what Moderaty would do without changing any comments on YouTube.',
		signInMoreLinks: 'More about Moderaty',
		home: 'Home',
		privacyPolicy: 'Privacy Policy',
		termsOfService: 'Terms of Service',
		contactSupport: 'Contact support',
		finishAccount: 'Finish creating your account',
		almostThere: 'Almost there',
		updatedTerms: 'Updated terms',
		finishAccountPrompt: 'To finish creating your account:',
		legalChanged: 'Our legal documents have changed — please review and accept the current version to continue.',
		createAccount: 'Create account',
		acceptContinue: 'Accept and continue',
		marketingText: 'Send me occasional product updates and moderation tips by e-mail (optional)',
		accountDeletedTitle: 'Your account has been closed',
		accountDeletedBody: 'Your data is now deleted and your account has been closed. The only record we keep is your consent to our legal documents, as the law requires; the e-mail it contains is erased after ten years.',
		accountDeletedBackHome: 'Back to Moderaty'
	},
	'pt-BR': {
		languageLabel: 'Idioma',
		english: 'English',
		portuguese: 'Português (Brasil)',
		apply: 'Aplicar',
		app: 'Aplicativo',
		dashboard: 'Painel',
		commentFinder: 'Buscar comentários',
		usage: 'Uso',
		team: 'Equipe',
		help: 'Ajuda',
		switchTeam: 'Trocar equipe',
		signOut: 'Sair',
		maintenance: 'Manutenção',
		moderationPaused: 'A moderação está pausada.',
		databaseUnavailable: 'O Moderaty não consegue acessar o banco de dados no momento — a moderação está pausada e suas configurações estão seguras. A página voltará a funcionar automaticamente; você não precisa fazer nada.',
		signInTitle: 'Entrar no Moderaty',
		signInDescription: 'Entre com sua conta Google e conecte seus canais do YouTube para começar a moderar comentários automaticamente.',
		signInGoogle: 'Entrar com o Google',
		signInScope: 'Entrar apenas confirma quem você é; isso não dá ao Moderaty acesso ao seu canal do YouTube. Conectar um canal é uma etapa separada, com a sua própria tela de permissão do Google.',
		signInPreview: 'Depois que um canal estiver conectado, uma prévia gratuita mostra o que o Moderaty faria sem alterar nenhum comentário no YouTube.',
		signInMoreLinks: 'Mais sobre o Moderaty',
		home: 'Início',
		privacyPolicy: 'Política de Privacidade',
		termsOfService: 'Termos de Serviço',
		contactSupport: 'Fale com o suporte',
		finishAccount: 'Conclua a criação da sua conta',
		almostThere: 'Quase lá',
		updatedTerms: 'Termos atualizados',
		finishAccountPrompt: 'Para concluir a criação da sua conta:',
		legalChanged: 'Nossos documentos jurídicos foram alterados — revise e aceite a versão atual para continuar.',
		createAccount: 'Criar conta',
		acceptContinue: 'Aceitar e continuar',
		marketingText: 'Quero receber ocasionalmente novidades do produto e dicas de moderação por e-mail (opcional)',
		accountDeletedTitle: 'Sua conta foi encerrada',
		accountDeletedBody: 'Seus dados foram excluídos e sua conta foi encerrada. O único registro que mantemos é o seu consentimento aos documentos legais, conforme exigido por lei; o e-mail que ele contém é apagado após dez anos.',
		accountDeletedBackHome: 'Voltar ao Moderaty'
	}
} as const;

export type MessageKey = keyof (typeof MESSAGES)['en'];

export function t(locale: Locale, key: MessageKey): string {
	const value = MESSAGES[locale][key];
	if (!value) throw new Error(`Missing ${locale} translation for ${key}`);
	return value;
}
