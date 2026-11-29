public with sharing class SpikeChildService {
    public static void afterUpdate(List<Spike_Child__c> rows) {
        for (Spike_Child__c c : rows) { System.debug(c.Status__c); }
    }
    public static String industryOf(Account a) { return a.Industry; }
    public static Object dynamic(SObject s) { return s.get('Status__c'); }
}
